import { Worker } from 'bullmq';
import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { decryptToken } from '../utils/tokenCrypto.js';
import {
  enqueueOutboundMessage,
  scheduleAbandonedCartFollowup,
  cancelAbandonedCartFollowup,
} from '../services/queueService.js';
import { handleCustomerMessage, transcribeAudioWithGroq } from '../services/aiAgentService.js';
import { checkAndIncrementMetaUsage, refundMetaUsage } from '../services/usageService.js';
import { getNotificationSettings } from '../services/settingsService.js';
import {
  createShopifyOrder,
  getValidShopifyAccessToken,
  normalizeShopifyDomain,
} from '../services/shopifyService.js';

import { redisConnection, redisWorkerConnection } from '../config/queue.js';

// --- Helper: 0-second Per-Conversation Redis Lock (prevents parallel race conditions on same user) ---
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

const acquireConversationLock = async (lockKey, ttlMs = 45000, maxWaitMs = 30000) => {
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    try {
      const acquired = await redisConnection.set(lockKey, token, 'PX', ttlMs, 'NX');
      if (acquired === 'OK') return token;
    } catch (err) {
      console.warn('[CONV LOCK WARN] Redis error, proceeding without lock:', err.message);
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  console.warn(`[CONV LOCK TIMEOUT] Proceeding after waiting ${maxWaitMs}ms for ${lockKey}`);
  return null;
};

const releaseConversationLock = async (lockKey, token) => {
  if (!token) return;
  try {
    await redisConnection.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
  } catch (err) {
    console.warn('[CONV LOCK RELEASE WARN]:', err.message);
  }
};

// --- Helper: Send Notification to Slack & Discord ---
const sendAlertToChannels = async (orgId, eventType, textMessage) => {
  try {
    const settings = await getNotificationSettings(orgId);
    if (!settings) return;

    const pushToWebhook = async (url, payload) => {
      if (!url) return;
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    };

    if (settings.slack && settings.slack[eventType] && settings.slack.webhookUrl) {
      await pushToWebhook(settings.slack.webhookUrl, { text: `🔔 *Grow SaaS Alert:*\n${textMessage}` });
    }

    if (settings.discord && settings.discord[eventType] && settings.discord.webhookUrl) {
      await pushToWebhook(settings.discord.webhookUrl, { content: `🔔 **Grow SaaS Alert:**\n${textMessage}` });
    }
  } catch (err) {
    console.error('[NOTIFICATION ERROR]', err.message);
  }
};

// --- Helper: Safe Message Insert (falls back gracefully if optional columns are missing) ---
const insertMessageSafe = async (payload) => {
  const optionalCols = ['status', 'image_url', 'media_url', 'media_type', 'reply_to_message_id'];
  const current = { ...payload };

  for (let attempt = 0; attempt <= optionalCols.length; attempt++) {
    const { data, error } = await supabase.from('messages').insert(current).select('id').single();
    if (!error) return data;

    const msg = String(error.message || '');
    const missingCol = optionalCols.find((col) => col in current && msg.includes(col));
    if (missingCol) {
      delete current[missingCol];
      continue;
    }

    console.error('[MSG INSERT ERROR]', msg);
    return null;
  }
  return null;
};

// --- Helper: Get or Create Conversation Thread (with race-condition retry) ---
const getOrCreateConversation = async (orgId, channel, customerId, customerName, initialMessage) => {
  try {
    const { data: conv, error } = await supabase
      .from('conversations')
      .select('*')
      .eq('org_id', orgId)
      .eq('customer_identifier', customerId)
      .eq('channel', channel)
      .maybeSingle();

    if (error) {
      console.error('CONVERSATION FETCH ERROR:', error.message);
      return null;
    }

if (conv) {
      await supabase
        .from('conversations')
        .update({
          last_message: initialMessage,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conv.id);
      return conv;
    }

    const { data: newConv, error: createError } = await supabase
      .from('conversations')
      .insert({
        org_id: orgId,
        customer_name: customerName,
        customer_identifier: customerId,
        channel: channel,
        last_message: initialMessage,
        status: 'open',
        ai_active: true,
        message_count: 0,
        updated_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (createError) {
      const { data: retryConv } = await supabase
        .from('conversations')
        .select('*')
        .eq('org_id', orgId)
        .eq('customer_identifier', customerId)
        .eq('channel', channel)
        .maybeSingle();
      if (retryConv) return retryConv;
      throw createError;
    }

    return newConv;
  } catch (err) {
    console.error('CONVERSATION SYNC ERROR:', err.message);
    return null;
  }
};

// --- Helper: Sync Order to Shopify (Auto-refreshes expiring Shopify offline token) ---
const syncOrderToShopify = async (orgId, orderData) => {
  try {
    const { data: shopifyInt } = await supabase
      .from('integrations')
      .select('*')
      .eq('org_id', orgId)
      .eq('platform', 'shopify')
      .limit(1)
      .maybeSingle();

    if (!shopifyInt || shopifyInt.is_connected === false || shopifyInt.status === 'disconnected') {
      return;
    }

    const creds = shopifyInt.credentials || {};
    const rawDomain =
      shopifyInt.page_id ||
      creds.shop_domain ||
      creds.shopDomain ||
      creds.shop;
    const shopDomain = normalizeShopifyDomain(rawDomain) || rawDomain;
    const accessToken = await getValidShopifyAccessToken(shopifyInt);

    if (shopDomain && accessToken) {
      await createShopifyOrder(shopDomain, accessToken, orderData);
    }
  } catch (err) {
    console.warn('[SHOPIFY SYNC WARNING]:', err.message);
  }
};


// --- Helper: Persist Incoming Customer Image to Supabase Storage (Permanent Public URL) ---
const persistInboundImage = async (orgId, integrationId, platform, rawImageUrl) => {
  if (!rawImageUrl) return null;
  if (String(rawImageUrl).includes('supabase.co/storage')) return rawImageUrl;

  try {
    const { data: integration } = await supabase
      .from('integrations')
      .select('access_token, credentials')
      .eq('org_id', orgId)
      .eq('id', integrationId)
      .maybeSingle();

    const creds = integration?.credentials || {};
    const rawToken =
      integration?.access_token ||
      creds.access_token ||
      creds.accessToken ||
      creds.apiKey ||
      process.env.META_SYSTEM_USER_TOKEN;
    const token = rawToken ? decryptToken(rawToken) : null;

    let downloadUrl = rawImageUrl;
    const headers = {};

    if (platform === 'whatsapp') {
      if (token) headers.Authorization = `Bearer ${token}`;

      if (!String(rawImageUrl).startsWith('http')) {
        if (!token) return null;
        const mediaRes = await fetch(`https://graph.facebook.com/v21.0/${rawImageUrl}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const mediaData = await mediaRes.json();
        if (!mediaData?.url) return null;
        downloadUrl = mediaData.url;
      }
    }

    if (!String(downloadUrl).startsWith('http')) return null;

    const res = await fetch(downloadUrl, { headers });
    if (!res.ok) return String(rawImageUrl).startsWith('http') ? rawImageUrl : null;

    const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(contentType)) {
      return String(rawImageUrl).startsWith('http') ? rawImageUrl : null;
    }

    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.byteLength > 5 * 1024 * 1024) {
      console.warn('[INBOUND IMAGE WARN] Customer image exceeds 5MB limit.');
      return String(rawImageUrl).startsWith('http') ? rawImageUrl : null;
    }

    const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
    const filePath = `${orgId}/inbound/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from('chat-media')
      .upload(filePath, buffer, {
        contentType: contentType === 'image/jpg' ? 'image/jpeg' : contentType,
        upsert: false,
      });

    if (uploadErr) {
      console.warn('[INBOUND IMAGE UPLOAD WARN]:', uploadErr.message);
      return String(rawImageUrl).startsWith('http') ? rawImageUrl : null;
    }

    const { data: publicData } = supabase.storage.from('chat-media').getPublicUrl(filePath);
    return publicData?.publicUrl || (String(rawImageUrl).startsWith('http') ? rawImageUrl : null);
  } catch (err) {
    console.warn('[INBOUND IMAGE PERSIST WARN]:', err.message);
    return String(rawImageUrl).startsWith('http') ? rawImageUrl : null;
  }
};

// --- Helper: Persist Incoming Customer Audio to Supabase Storage (Permanent Public URL, Max 10MB) ---
const persistInboundAudio = async (orgId, integrationId, platform, rawAudioUrl, audioMediaId) => {
  if (rawAudioUrl && String(rawAudioUrl).includes('supabase.co/storage')) return rawAudioUrl;

  try {
    const { data: integration } = await supabase
      .from('integrations')
      .select('access_token, credentials')
      .eq('org_id', orgId)
      .eq('id', integrationId)
      .maybeSingle();

    const creds = integration?.credentials || {};
    const rawToken =
      integration?.access_token ||
      creds.access_token ||
      creds.accessToken ||
      creds.apiKey ||
      process.env.META_SYSTEM_USER_TOKEN;
    const token = rawToken ? decryptToken(rawToken) : null;

    let downloadUrl = rawAudioUrl || null;
    const headers = {};

    if (platform === 'whatsapp') {
      if (token) headers.Authorization = `Bearer ${token}`;
      const targetId = audioMediaId || (!String(rawAudioUrl || '').startsWith('http') ? rawAudioUrl : null);

      if (!downloadUrl && targetId) {
        if (!token) return null;
        const mediaRes = await fetch(`https://graph.facebook.com/v21.0/${targetId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const mediaData = await mediaRes.json();
        if (!mediaData?.url) return null;
        downloadUrl = mediaData.url;
      }
    }

    if (!downloadUrl || !String(downloadUrl).startsWith('http')) return null;

    const res = await fetch(downloadUrl, { headers });
    if (!res.ok) return String(rawAudioUrl || '').startsWith('http') ? rawAudioUrl : null;

    const rawContentType = (res.headers.get('content-type') || 'audio/ogg').split(';')[0].trim().toLowerCase();
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.byteLength > 10 * 1024 * 1024) {
      console.warn('[INBOUND AUDIO WARN] Customer audio exceeds 10MB limit.');
      return null;
    }

    let ext = 'ogg';
    let contentType = 'audio/ogg';
    if (rawContentType.includes('mpeg') || rawContentType.includes('mp3')) {
      ext = 'mp3';
      contentType = 'audio/mpeg';
    } else if (rawContentType.includes('mp4') || rawContentType.includes('aac') || rawContentType.includes('m4a')) {
      ext = 'm4a';
      contentType = 'audio/mp4';
    } else if (rawContentType.includes('webm')) {
      ext = 'webm';
      contentType = 'audio/webm';
    }

    const filePath = `${orgId}/inbound/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const { error: uploadErr } = await supabase.storage
      .from('chat-media')
      .upload(filePath, buffer, { contentType, upsert: false });

    if (uploadErr) {
      console.warn('[INBOUND AUDIO UPLOAD WARN]:', uploadErr.message);
      return String(rawAudioUrl || '').startsWith('http') ? rawAudioUrl : null;
    }

    const { data: publicData } = supabase.storage.from('chat-media').getPublicUrl(filePath);
    return publicData?.publicUrl || null;
  } catch (err) {
    console.warn('[INBOUND AUDIO PERSIST WARN]:', err.message);
    return String(rawAudioUrl || '').startsWith('http') ? rawAudioUrl : null;
  }
};

// --- Helper: Merge rapid burst events (e.g. photo + follow-up text within 2.5s) ---
const mergeBurstEvents = (rawItems) => {
  const parsed = [];
  for (const raw of rawItems) {
    try {
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (obj && typeof obj === 'object') parsed.push(obj);
    } catch (_) {}
  }

  const textParts = [];
  let customerName = null;
  let imageUrl = null;
  let audioUrl = null;
  let audioMediaId = null;
  let platformMessageId = null;
  let replyToMessageId = null;

let imagePlatformMessageId = null;

  for (const item of parsed) {
    if (item.customerName) customerName = item.customerName;
    const txt = String(item.messageText || '').trim();
    const isMediaPlaceholder =
      (item.imageUrl && (txt === '[Image]' || txt === '[Customer sent an image]')) ||
      ((item.audioUrl || item.audioMediaId) && txt === '[Voice message]');
    if (txt && !isMediaPlaceholder) {
      textParts.push(txt);
    }
    if (item.imageUrl) {
      imageUrl = item.imageUrl;
      if (item.platformMessageId) imagePlatformMessageId = item.platformMessageId;
    }
    if (item.audioUrl) audioUrl = item.audioUrl;
    if (item.audioMediaId) audioMediaId = item.audioMediaId;
    if (item.platformMessageId) platformMessageId = item.platformMessageId;
    if (!replyToMessageId && item.replyToMessageId) replyToMessageId = item.replyToMessageId;
  }

  if (imagePlatformMessageId) {
    platformMessageId = imagePlatformMessageId;
  }
  return {
    customerName,
    messageText: textParts.join('\n'),
    imageUrl,
    audioUrl,
    audioMediaId,
    platformMessageId,
    replyToMessageId,
    mergedCount: parsed.length,
  };
};

// ─── INBOUND WORKER ──────────────────────────────────────────────────────────

export const inboundWorker = new Worker(
  'inbound-events',
  async (job) => {
    const {
      platform,
      orgId,
      integrationId,
      senderId,
      burstBufferKey = null,
      burstLatestKey = null,
    } = job.data;

    let {
      customerName,
      messageText,
      imageUrl = null,
      audioUrl = null,
      audioMediaId = null,
      platformMessageId = null,
      replyToMessageId = null,
    } = job.data;
  // Fast-path: skip already superseded burst jobs before waiting on per-conversation lock
    if (!job.data._mergedEvent && burstLatestKey) {
      const latestJobId = await redisConnection.get(burstLatestKey);
      if (latestJobId && latestJobId !== job.id) {
        return { status: 'skipped', reason: 'superseded_by_newer_burst' };
      }
    }
    // 1. Acquire Per-Conversation Redis Lock FIRST so burst draining & DB writes never race
    const lockKey = `conv-lock:${orgId}:${platform}:${senderId}`;
    const lockToken = await acquireConversationLock(lockKey);

    try {
      // 1B. Drain coalesced burst buffer (retry-safe via _mergedEvent snapshot + LTRIM)
      if (job.data._mergedEvent) {
        ({
          customerName,
          messageText,
          imageUrl,
          audioUrl,
          audioMediaId,
          platformMessageId,
          replyToMessageId,
        } = job.data._mergedEvent);
      } else if (burstBufferKey && burstLatestKey) {
        const latestJobId = await redisConnection.get(burstLatestKey);
        if (latestJobId && latestJobId !== job.id) {
          return { status: 'skipped', reason: 'superseded_by_newer_burst' };
        }

        const rawItems = await redisConnection.lrange(burstBufferKey, 0, -1);
        if (!rawItems || rawItems.length === 0) {
          return { status: 'skipped', reason: 'burst_already_drained' };
        }

        const merged = mergeBurstEvents(rawItems);
        await job.updateData({ ...job.data, _mergedEvent: merged });
        await redisConnection.ltrim(burstBufferKey, rawItems.length, -1);

        if (merged.mergedCount > 1) {
          console.log(
            `[INBOUND BURST MERGED] Merged ${merged.mergedCount} events for ${platform}:${senderId}`
          );
        }

        ({
          customerName,
          messageText,
          imageUrl,
          audioUrl,
          audioMediaId,
          platformMessageId,
          replyToMessageId,
        } = merged);
      }

      // 2. Idempotency Guard: Skip if this exact Meta message ID was already saved
      if (platformMessageId) {
        const { data: existing } = await supabase
          .from('messages')
          .select('id')
          .eq('org_id', orgId)
          .eq('platform_message_id', platformMessageId)
          .maybeSingle();

        if (existing) {
          console.log(`[INBOUND] Duplicate platformMessageId ${platformMessageId}, skipping.`);
          return { status: 'skipped', reason: 'duplicate' };
        }
      }

      let finalMessageText = messageText || '';
      const hasIncomingAudio = Boolean(audioUrl || audioMediaId);

      if (!finalMessageText && !imageUrl && !hasIncomingAudio) {
        console.log(`[INBOUND WORKER] Empty message content for job ${job.id}, skipping.`);
        return { status: 'skipped', reason: 'empty_content' };
      }

      // 3. Persist Incoming Media (Audio or Image) to Supabase Storage FIRST so Inbox never blocks
      const persistedAudioUrl = hasIncomingAudio
        ? await persistInboundAudio(orgId, integrationId, platform, audioUrl, audioMediaId)
        : null;

      const persistedImageUrl = imageUrl
        ? await persistInboundImage(orgId, integrationId, platform, imageUrl)
        : null;

      const mediaUrl = persistedAudioUrl || persistedImageUrl || null;
      const mediaType = persistedAudioUrl ? 'audio' : persistedImageUrl ? 'image' : 'text';
      const initialDisplayContent =
        finalMessageText || (mediaType === 'audio' ? '[Voice message]' : mediaType === 'image' ? '[Image]' : '');

      // 4. Get or Create Conversation Thread
      const conv = await getOrCreateConversation(
        orgId,
        platform,
        senderId,
        customerName || senderId,
        mediaType === 'audio'
          ? '🎤 Voice message'
          : mediaType === 'image'
            ? `📷 ${finalMessageText || '[Image]'}`
            : initialDisplayContent
      );

      if (!conv) {
        throw new Error('Failed to get or create conversation');
      }

     const customerMsgNowIso = new Date().toISOString();

      // 5. Save Incoming Customer Message Immediately (with reply_to_message_id for Swipe-to-Reply)
      const savedCustomerMsg = await insertMessageSafe({
        conversation_id: conv.id,
        org_id: orgId,
        sender: 'customer',
        content: initialDisplayContent,
        platform_message_id: platformMessageId || null,
        reply_to_message_id: replyToMessageId || null,
        image_url: persistedImageUrl,
        media_url: mediaUrl,
        media_type: mediaType,
        status: 'received',
        created_at: customerMsgNowIso,
      });

      // Cancel any pending abandoned-cart reminder & refresh Meta 24h window anchor
      await cancelAbandonedCartFollowup(orgId, conv.id);
      try {
        await supabase
          .from('conversations')
          .update({
            last_customer_message_at: customerMsgNowIso,
            abandoned_followup_sent_at: null,
          })
          .eq('id', conv.id);
      } catch (winErr) {
        console.warn('[ABANDONED CART TIMESTAMP WARN]:', winErr.message);
      }

      // 6. Fetch full bot_configs ONCE (used for pause guard, transcription, and Agent Layer 2)
      const { data: botConfig } = await supabase
        .from('bot_configs')
        .select('*')
        .eq('org_id', orgId)
        .limit(1)
        .maybeSingle();

      const botLanguage = botConfig?.bot_language || 'auto';

      // 7. Audio Transcription (updates saved DB message with transcript)
      const isVoicePlaceholder = !finalMessageText || finalMessageText === '[Voice message]';
      if (persistedAudioUrl && isVoicePlaceholder) {
        try {
          const transcribed = await transcribeAudioWithGroq(
            persistedAudioUrl,
            botLanguage === 'auto' ? null : botLanguage
          );
          if (transcribed && transcribed.trim()) {
            finalMessageText = transcribed.trim();
            if (savedCustomerMsg?.id) {
              await supabase
                .from('messages')
                .update({ content: finalMessageText })
                .eq('id', savedCustomerMsg.id);
            }
          }
        } catch (err) {
          console.error('[AUDIO TRANSCRIBE ERROR]:', err.message);
        }
      }

      // 8A. Overall Store Pause Guard
      if (botConfig && botConfig.is_active === false) {
        console.log(`[OVERALL PAUSE] Store AI is OFF (bot_configs.is_active=false) for org ${orgId}. Skipping bot reply.`);
        return { status: 'skipped', reason: 'overall_store_paused' };
      }

      // 8B. Single Customer Pause Guard
      if (conv.ai_active === false) {
        console.log(`[AI PAUSED] Bot is paused by human agent for conversation ${conv.id}. Skipping bot reply.`);
        return { status: 'skipped', reason: 'human_takeover_active' };
      }

      // 9. Fetch Store Products, Rolling Chat History (excluding current msg), Quoted Msg & Pending Order
const { data: products } = await supabase
        .from('products')
        .select('id, org_id, name, price, description, stock_status, image_url, shopify_product_id')
        .eq('org_id', orgId);

      let historyQuery = supabase
        .from('messages')
        .select('sender, content, created_at')
        .eq('conversation_id', conv.id);

      if (savedCustomerMsg?.id) {
        historyQuery = historyQuery.neq('id', savedCustomerMsg.id);
      }

     const { data: chatHistory } = await historyQuery
        .order('created_at', { ascending: false })
        .limit(16);

      const conversationHistory = (chatHistory || [])
        .filter((m) => !(m.sender !== 'customer' && m.content === '[Image]'))
        .slice(0, 8)
        .reverse()
        .map((m) => ({
          role: m.sender === 'customer' ? 'user' : 'assistant',
          content: m.content || '',
          direction: m.sender === 'customer' ? 'incoming' : 'outgoing',
          message: m.content || '',
        }));

     // Resolve Swipe-to-Reply quoted message if present (safe fallback if provider_message_id column is absent)
      let repliedToMessage = null;
      if (replyToMessageId && /^[a-zA-Z0-9_.:+=$/-]{1,256}$/.test(String(replyToMessageId))) {
        const safeMid = String(replyToMessageId).trim();
        let { data: quotedRow, error: quotedErr } = await supabase
          .from('messages')
          .select('sender, content, image_url, media_type')
          .eq('conversation_id', conv.id)
          .or(`platform_message_id.eq."${safeMid}",provider_message_id.eq."${safeMid}"`)
          .limit(1)
          .maybeSingle();

        if (quotedErr && quotedErr.message?.includes('provider_message_id')) {
          ({ data: quotedRow } = await supabase
            .from('messages')
            .select('sender, content, image_url, media_type')
            .eq('conversation_id', conv.id)
            .eq('platform_message_id', safeMid)
            .limit(1)
            .maybeSingle());
        }

        if (quotedRow) {
          let matchedProduct = null;
          if (quotedRow.image_url && Array.isArray(products) && products.length > 0) {
            const qUrl = String(quotedRow.image_url).trim();
            const found = products.find((p) => String(p.image_url || '').includes(qUrl));
            if (found) {
              matchedProduct = {
                id: String(found.id),
                name: found.name,
                price: Number(found.price || 0) || 0,
                in_stock:
                  String(found.stock_status || 'in_stock')
                    .trim()
                    .toLowerCase()
                    .replace(/\s+/g, '_') !== 'out_of_stock',
              };
            }
          }
          repliedToMessage = { ...quotedRow, matched_product: matchedProduct };
        }
      }

      // Fetch active pending order for this conversation (modifiable ONLY while status === 'pending')
      const rawConvDraft =
        conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
          ? conv.draft_order
          : {};
      const lastOrderId =
        typeof (rawConvDraft.last_order_id || rawConvDraft._last_order_id) === 'string' &&
        String(rawConvDraft.last_order_id || rawConvDraft._last_order_id).trim()
          ? String(rawConvDraft.last_order_id || rawConvDraft._last_order_id).trim()
          : null;

      let activePendingOrder = null;
      if (lastOrderId) {
        const { data: pendingRow } = await supabase
          .from('orders')
          .select('*')
          .eq('org_id', orgId)
          .eq('order_id', lastOrderId)
          .eq('status', 'pending')
          .maybeSingle();
        if (pendingRow) activePendingOrder = pendingRow;
      } else {
        const { data: convPendingRow, error: convPendingErr } = await supabase
          .from('orders')
          .select('*')
          .eq('org_id', orgId)
          .eq('conversation_id', conv.id)
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!convPendingErr && convPendingRow) activePendingOrder = convPendingRow;
      }

            // 10. Check Usage Limits & Invoke Stateful Hybrid AI Agent
      let usage = { allowed: true };
      try {
        usage = await checkAndIncrementMetaUsage(orgId, senderId);
      } catch (e) {
        console.error('[USAGE CHECK ERROR]', e.message);
        usage = { allowed: false, reason: 'usage check failed' };
      }

      let aiResponse = null;
      if (!usage.allowed) {
        console.log(`[AI BLOCKED] Org ${orgId} reached Meta limit (${usage.reason})`);
        aiResponse = {
          reply: '⚠️ Limit reached! Please upgrade or renew your plan to continue using AI.',
          handover: true,
          handoverReason: `Meta usage limit reached (${usage.reason})`,
          stateDirty: false,
          committedOrder: null,
          imagesToSend: [],
          toolTrace: [],
        };
      } else {
        aiResponse = await handleCustomerMessage({
          customerMessage: finalMessageText,
          orgId,
          conversationId: conv.id,
          platform,
          senderId,
          customerName: customerName || conv.customer_name || null,
          storeProducts: products || [],
          conversationHistory,
          imageUrl: persistedImageUrl || imageUrl || null,
          draftOrder: rawConvDraft,
          activePendingOrder,
          repliedToMessage,
          botConfig: botConfig || null,
        });
      }


      if (Array.isArray(aiResponse?.toolTrace) && aiResponse.toolTrace.length > 0) {
        console.log(
          `[AGENT TRACE] conv=${conv.id} tools=${aiResponse.toolTrace.map((t) => `${t.tool}(${t.ok ? 'ok' : 'err'})`).join(' -> ')}`
        );
      }

// 11. Persist Updated Agent State (Draft Cart / Suggested Products / Reset after Commit)
      if (aiResponse?.stateDirty && aiResponse.updatedState && typeof aiResponse.updatedState === 'object') {
        try {
          conv.draft_order = aiResponse.updatedState;
          await supabase
            .from('conversations')
            .update({
              draft_order: aiResponse.updatedState,
              draft_updated_at: aiResponse.committedOrder ? null : new Date().toISOString(),
            })
            .eq('id', conv.id);
        } catch (stateErr) {
          console.warn('[AGENT STATE SAVE WARN]:', stateErr.message);
        }
      }

      // 11B. Schedule or Cancel Abandoned Cart Auto Follow-up (Meta platforms only, strictly inside 24h window)
      const latestAgentState = aiResponse?.updatedState || rawConvDraft;
      const latestStage = String(latestAgentState?.stage || '').toUpperCase();
      const hasAbandonedCartItems =
        Array.isArray(latestAgentState?.items) &&
        latestAgentState.items.length > 0 &&
        (latestStage === 'COLLECTING' || latestStage === 'AWAITING_CONFIRMATION');

      if (
        botConfig?.abandoned_cart_enabled === true &&
        !aiResponse?.committedOrder &&
        !aiResponse?.handover &&
        hasAbandonedCartItems
      ) {
        await scheduleAbandonedCartFollowup({
          orgId,
          conversationId: conv.id,
          platform,
          integrationId,
          senderId,
          delayMinutes: botConfig.abandoned_cart_delay_minutes || 120,
        });
      } else {
        await cancelAbandonedCartFollowup(orgId, conv.id);
      }

      // 12. Post-Commit Side Effects (Shopify Sync + Slack/Discord Order Alerts)
      if (aiResponse?.committedOrder) {
        const committed = aiResponse.committedOrder;
        if (committed.action === 'created') {
          try {
            await syncOrderToShopify(orgId, {
              customer_name: committed.customer_name,
              phone_number: committed.customer_phone,
              delivery_address: committed.address,
              product_title: committed.products,
              product_quantity: committed.quantity,
              items: committed.items,
              order_id: committed.order_id,
              delivery_charge: committed.delivery_fee,
              delivery_fee: committed.delivery_fee,
              subtotal: committed.subtotal,
              totalPrice: committed.grand_total,
              currency: committed.currency,
            });
          } catch (shopifyErr) {
            console.warn('[SHOPIFY SYNC WARNING]:', shopifyErr.message);
          }

          try {
            const alertMsg = `🛍️ New Order Received (${platform.toUpperCase()})!\n🆔 Order: ${committed.order_id}\n👤 Customer: ${committed.customer_name}\n📞 Phone: ${committed.customer_phone || 'N/A'}\n📦 Items: ${committed.products} (Qty: ${committed.quantity})\n🚚 Delivery: ${committed.currency || ''}${committed.delivery_fee}\n💰 Total: ${committed.currency || ''}${committed.grand_total}`;
            await sendAlertToChannels(orgId, 'notifyOnOrderUpdate', alertMsg);
          } catch (alertErr) {
            console.warn('[ALERT CHANNELS WARNING]:', alertErr.message);
          }
        } else if (committed.action === 'updated') {
          try {
            const alertMsg = `✏️ Pending Order Updated (${platform.toUpperCase()})!\n🆔 Order: ${committed.order_id}\n👤 Customer: ${committed.customer_name}\n📞 Phone: ${committed.customer_phone || 'N/A'}\n📦 Updated Items: ${committed.products} (Qty: ${committed.quantity})\n🚚 Delivery: ${committed.currency || ''}${committed.delivery_fee}\n💰 New Total: ${committed.currency || ''}${committed.grand_total}`;
            await sendAlertToChannels(orgId, 'notifyOnOrderUpdate', alertMsg);
          } catch (alertErr) {
            console.warn('[ALERT CHANNELS WARNING]:', alertErr.message);
          }
        }
      }

      const isHandover = Boolean(aiResponse?.handover);

      // 13. Send Handover Alert if Triggered
      if (isHandover) {
        const reasonLine = aiResponse?.handoverReason ? `\n*Reason:* ${aiResponse.handoverReason}` : '';
        await sendAlertToChannels(
          orgId,
          'notifyOnHandover',
          `🚨 *Human Assistance Requested!*\n*Platform:* ${platform.toUpperCase()}\n*Customer ID:* ${senderId}${reasonLine}\n*Last Message:* "${finalMessageText}"\n\nPlease check the GROWCORE Unified Inbox to assist the customer.`
        );
      }

      const replyText =
        typeof aiResponse === 'string'
          ? aiResponse
          : aiResponse?.reply || 'Sorry, I could not process your request.';

      const imagesToSend = Array.isArray(aiResponse?.imagesToSend)
        ? aiResponse.imagesToSend.filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 6)
        : [];

      // 14. Enqueue Outbound Text Reply
      if (replyText) {
        const payload =
          platform === 'whatsapp'
            ? { type: 'text', text: { body: replyText } }
            : { text: replyText };

            const savedMsg = await insertMessageSafe({
          conversation_id: conv.id,
          org_id: orgId,
          sender: 'bot',
          content: replyText,
          image_url: null,
          status: 'queued',
          created_at: new Date().toISOString(),
        });


        await enqueueOutboundMessage({
          platform,
          orgId,
          integrationId,
          recipientId: senderId,
          messagePayload: payload,
          messageId: savedMsg?.id || null,
          conversationId: conv.id,
          senderType: 'bot',
          isHandoverMessage: isHandover,
          priority: 1,
        });

        await supabase
          .from('conversations')
          .update({ last_message: replyText, updated_at: new Date().toISOString() })
          .eq('id', conv.id);
      }

      // 15. Enqueue DB-Verified Product Images (save row with messageId so Swipe-to-Reply on bot photos resolves)
      for (let i = 0; i < imagesToSend.length; i++) {
        const cleanUrl = imagesToSend[i];
        const imagePayload =
          platform === 'whatsapp'
            ? { type: 'image', image: { link: cleanUrl } }
            : {
                attachment: {
                  type: 'image',
                  payload: { url: cleanUrl, is_reusable: true },
                },
              };

               const savedImgMsg = await insertMessageSafe({
          conversation_id: conv.id,
          org_id: orgId,
          sender: 'bot',
          content: '[Image]',
          image_url: cleanUrl,
          media_url: cleanUrl,
          media_type: 'image',
          status: 'queued',
          created_at: new Date(Date.now() + (i + 1) * 50).toISOString(),
        });


        await enqueueOutboundMessage({
          platform,
          orgId,
          integrationId,
          recipientId: senderId,
          messagePayload: imagePayload,
          messageId: savedImgMsg?.id || null,
          conversationId: conv.id,
          senderType: 'bot',
          isHandoverMessage: isHandover,
          priority: 2,
          delay: (i + 1) * 350,
        });
      }

      return { status: 'processed', senderId, tools: aiResponse?.toolTrace || [] };
    } finally {
      await releaseConversationLock(lockKey, lockToken);
    }
  },
  {
    connection: redisWorkerConnection,
    concurrency: 5,
    lockDuration: 120000,
    stalledInterval: 30000,
    maxStalledCount: 1,
  }
);

inboundWorker.on('completed', (job) => {
  console.log(`[INBOUND WORKER COMPLETED] Job ${job.id} processed successfully.`);
});

inboundWorker.on('failed', (job, err) => {
  console.error(`[INBOUND WORKER FAILED] Job ${job?.id} failed: ${err.message}`);
});

inboundWorker.on('error', (err) => {
  console.error(`[INBOUND WORKER ERROR] ${err.message}`);
});

async function gracefulShutdown(signal) {
  console.log(`[INBOUND WORKER] Received ${signal}, closing inboundWorker...`);
  try {
    await inboundWorker.close();
    console.log('[INBOUND WORKER] Closed gracefully');
  } catch (e) {
    console.error(`[INBOUND WORKER] Shutdown error: ${e.message}`);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

export default inboundWorker;