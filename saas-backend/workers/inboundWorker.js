// saas-backend/workers/inboundWorker.js
import { Worker, DelayedError } from 'bullmq';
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
import {
  QUEUE_SHARD_COUNT,
  getInboundQueueName,
  getShardQueuePrefix,
  pushToDeadLetterQueue,
  redisConnection,
  redisWorkerConnection,
} from '../config/queue.js';
import {
  getBotConfigCached,
  getStoreProductsCached,
  getIntegrationByIdCached,
  getConversationAiActiveCached,
  setConversationAiActiveCache,
} from '../services/cacheService.js';
import {
  checkInboundOrgFairness,
  checkInboundSenderRateLimit,
  shouldSendHandoverAlert,
  getAssignedShardIndices,
} from '../services/rateLimitService.js';


const INBOUND_CONCURRENCY = Math.min(
  Math.max(Number.parseInt(process.env.INBOUND_WORKER_CONCURRENCY || '10', 10) || 10, 1),
  100
);

// --- Helper: Non-Blocking Per-Conversation Redis Lock ---
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

const tryAcquireConversationLock = async (lockKey, ttlMs = 45000, maxAttempts = 3) => {
  const token = crypto.randomBytes(12).toString('hex');
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const acquired = await redisConnection.set(lockKey, token, 'PX', ttlMs, 'NX');
      if (acquired === 'OK') return { acquired: true, token };
    } catch (err) {
      // Fail-open if Redis has a transient error
      console.warn('[CONV LOCK WARN] Redis error, proceeding fail-open:', err.message);
      return { acquired: true, token: null };
    }
    if (i < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return { acquired: false, token: null };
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
        signal: AbortSignal.timeout(8000),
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

// --- Helper: Safe Message Insert ---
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

// --- Helper: Get or Create Conversation Thread ---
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
        channel,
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

// --- Helper: Sync Order to Shopify ---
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

// --- Helper: Persist Incoming Customer Image (uses cached integration credentials) ---
const persistInboundImage = async (orgId, integrationId, platform, rawImageUrl) => {
  if (!rawImageUrl) return null;
  if (String(rawImageUrl).includes('supabase.co/storage')) return rawImageUrl;

  try {
    const integration = await getIntegrationByIdCached(orgId, integrationId);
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
          signal: AbortSignal.timeout(8000),
        });
        const mediaData = await mediaRes.json();
        if (!mediaData?.url) return null;
        downloadUrl = mediaData.url;
      }
    }

    if (!String(downloadUrl).startsWith('http')) return null;

    const res = await fetch(downloadUrl, { headers, signal: AbortSignal.timeout(10000) });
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

// --- Helper: Persist Incoming Customer Audio (uses cached integration credentials) ---
const persistInboundAudio = async (orgId, integrationId, platform, rawAudioUrl, audioMediaId) => {
  if (rawAudioUrl && String(rawAudioUrl).includes('supabase.co/storage')) return rawAudioUrl;

  try {
    const integration = await getIntegrationByIdCached(orgId, integrationId);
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
          signal: AbortSignal.timeout(8000),
        });
        const mediaData = await mediaRes.json();
        if (!mediaData?.url) return null;
        downloadUrl = mediaData.url;
      }
    }

    if (!downloadUrl || !String(downloadUrl).startsWith('http')) return null;

    const res = await fetch(downloadUrl, { headers, signal: AbortSignal.timeout(12000) });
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

// --- Helper: Merge rapid burst events ---
const mergeBurstEvents = (rawItems) => {
  const parsed = [];
  for (const raw of rawItems) {
    try {
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (obj && typeof obj === 'object') parsed.push(obj);
    } catch {}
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

// ─── CORE INBOUND PROCESSOR (STATELESS & SHARD-AGNOSTIC) ─────────────────────

async function processInboundJob(job, token) {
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

  // 0A. Fast-path: skip superseded burst jobs before fairness gate or lock
  if (!job.data._mergedEvent && burstLatestKey) {
    const latestJobId = await redisConnection.get(burstLatestKey);
    if (latestJobId && latestJobId !== job.id) {
      return { status: 'skipped', reason: 'superseded_by_newer_burst' };
    }
  }

  // 0A2. Per-Sender Anti-Spam Shield (prevents one sender from burning LLM tokens / fairness budget)
  const senderCheck = await checkInboundSenderRateLimit(orgId, platform, senderId);
  if (!senderCheck.allowed) {
    console.warn(`[INBOUND SPAM BLOCKED] Org:${orgId} ${platform}:${senderId} exceeded sender RPM.`);
    return { status: 'skipped', reason: 'sender_rate_limited' };
  }

  // 0B. Per-Org Fairness Gate (prevents 1 viral shop from starving other shops)
  const fairness = await checkInboundOrgFairness(orgId);

  if (!fairness.allowed && token) {
    const jitter = Math.floor(Math.random() * 400);
    await job.moveToDelayed(Date.now() + fairness.retryAfterMs + jitter, token);
    throw new DelayedError();
  }

  // 1. Non-Blocking Per-Conversation Redis Lock (preserves strict conversation ordering)
  const lockKey = `conv-lock:{${orgId}:${platform}:${senderId}}`;
  const lockResult = await tryAcquireConversationLock(lockKey, 45000, 3);
  if (!lockResult.acquired) {
    if (token) {
      const jitter = Math.floor(Math.random() * 400);
      await job.moveToDelayed(Date.now() + 900 + jitter, token);
      throw new DelayedError();
    }
    throw new Error(`Conversation lock busy for ${orgId}:${senderId}`);
  }

  const lockToken = lockResult.token;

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
        console.log(`[INBOUND BURST MERGED] Merged ${merged.mergedCount} events for ${platform}:${senderId}`);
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

    // 2. DB Idempotency Guard (secondary shield if Redis was restarted)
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
      return { status: 'skipped', reason: 'empty_content' };
    }

    // 3. Persist Incoming Media (Audio or Image) to Supabase Storage FIRST
    const [persistedAudioUrl, persistedImageUrl] = await Promise.all([
      hasIncomingAudio
        ? persistInboundAudio(orgId, integrationId, platform, audioUrl, audioMediaId)
        : Promise.resolve(null),
      imageUrl
        ? persistInboundImage(orgId, integrationId, platform, imageUrl)
        : Promise.resolve(null),
    ]);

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

    await setConversationAiActiveCache(orgId, conv.id, conv.ai_active !== false);

    const customerMsgNowIso = new Date().toISOString();

    // 5. Save Incoming Customer Message Immediately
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

    // 6. Fetch bot_configs from Redis cache (falls back to Supabase on miss)
    const botConfig = await getBotConfigCached(orgId);
    const botLanguage = botConfig?.bot_language || 'auto';

    // 7. Audio Transcription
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
      return { status: 'skipped', reason: 'overall_store_paused' };
    }

    // 8B. Single Customer Pause Guard
    if (conv.ai_active === false) {
      return { status: 'skipped', reason: 'human_takeover_active' };
    }

    // 9. Fetch Cached Products + Recent History in parallel
    let historyQuery = supabase
      .from('messages')
      .select('sender, content, created_at')
      .eq('conversation_id', conv.id);

    if (savedCustomerMsg?.id) {
      historyQuery = historyQuery.neq('id', savedCustomerMsg.id);
    }

    const [products, { data: chatHistory }] = await Promise.all([
      getStoreProductsCached(orgId),
      historyQuery.order('created_at', { ascending: false }).limit(16),
    ]);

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

    // Resolve Swipe-to-Reply quoted message if present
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

    // Fetch active pending order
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
      try {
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
      } catch (aiErr) {
        if (typeof refundMetaUsage === 'function') {
          await refundMetaUsage(orgId, senderId).catch(() => {});
        }
        throw aiErr;
      }
    }

    if (Array.isArray(aiResponse?.toolTrace) && aiResponse.toolTrace.length > 0) {
      console.log(
        `[AGENT TRACE] conv=${conv.id} tools=${aiResponse.toolTrace.map((t) => `${t.tool}(${t.ok ? 'ok' : 'err'})`).join(' -> ')}`
      );
    }

       // 11. Persist Updated Agent State with Optimistic Version Check (draft_version)
    if (aiResponse?.stateDirty && aiResponse.updatedState && typeof aiResponse.updatedState === 'object') {
      try {
        const expectedVersion = Number.isInteger(conv.draft_version)
          ? conv.draft_version
          : Number(rawConvDraft?._version) || 0;
        const nextVersion = expectedVersion + 1;
        const versionedState = {
          ...aiResponse.updatedState,
          _version: nextVersion,
        };

        let { data: updatedConvRow, error: stateUpdateErr } = await supabase
          .from('conversations')
          .update({
            draft_order: versionedState,
            draft_version: nextVersion,
            draft_updated_at: aiResponse.committedOrder ? null : new Date().toISOString(),
          })
          .eq('id', conv.id)
          .eq('org_id', orgId)
          .eq('draft_version', expectedVersion)
          .select('id, draft_version')
          .maybeSingle();

        if (stateUpdateErr && stateUpdateErr.message?.includes('draft_version')) {
          await supabase
            .from('conversations')
            .update({
              draft_order: versionedState,
              draft_updated_at: aiResponse.committedOrder ? null : new Date().toISOString(),
            })
            .eq('id', conv.id)
            .eq('org_id', orgId);
        } else if (!stateUpdateErr && !updatedConvRow) {
          console.warn(
            `[DRAFT VERSION CONFLICT] Skipped stale draft write for conv=${conv.id} (expected v${expectedVersion})`
          );
        } else {
          conv.draft_order = versionedState;
          conv.draft_version = nextVersion;
        }
      } catch (stateErr) {
        console.warn('[AGENT STATE SAVE WARN]:', stateErr.message);
      }
    }


    // 11B. Schedule or Cancel Abandoned Cart Auto Follow-up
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

    // 12. Post-Commit Side Effects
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

        // 13. Send Handover Alert if Triggered (with 10-min per-conversation cooldown)
    if (isHandover && (await shouldSendHandoverAlert(orgId, conv.id))) {
      const reasonLine = aiResponse?.handoverReason ? `\n*Reason:* ${aiResponse.handoverReason}` : '';

      await sendAlertToChannels(
        orgId,
        'notifyOnHandover',
        `🚨 *Human Assistance Requested!*\n*Platform:* ${platform.toUpperCase()}\n*Customer ID:* ${senderId}${reasonLine}\n*Last Message:* "${finalMessageText}"\n\nPlease check the GROWCORE Unified Inbox to assist the customer.`
      );
    }

    // 13B. Pre-Enqueue Race-Condition Guard (if human agent clicked Pause while LLM was running)
    if (!isHandover) {
      const [freshBotCfg, convAiActive] = await Promise.all([
        getBotConfigCached(orgId),
        getConversationAiActiveCached(orgId, conv.id),
      ]);
      if ((freshBotCfg && freshBotCfg.is_active === false) || convAiActive === false) {
        console.log(`[INBOUND PRE-SEND PAUSE] Skipping reply for conv=${conv.id} (paused mid-turn).`);
        return { status: 'skipped', reason: 'paused_during_generation' };
      }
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
        mediaType: 'text',
        isHandoverMessage: isHandover,
        priority: 1,
      });

      await supabase
        .from('conversations')
        .update({ last_message: replyText, updated_at: new Date().toISOString() })
        .eq('id', conv.id);
    }

    // 15. Enqueue DB-Verified Product Images as Separate Jobs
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
        mediaType: 'image',
        isHandoverMessage: isHandover,
        priority: 2,
        delay: (i + 1) * 350,
      });
    }

    return { status: 'processed', senderId, tools: aiResponse?.toolTrace || [] };
  } finally {
    await releaseConversationLock(lockKey, lockToken);
  }
}

// ─── SHARD-AWARE WORKER POOL ─────────────────────────────────────────────────

const assignedShards = getAssignedShardIndices(QUEUE_SHARD_COUNT);

export const inboundWorkers = assignedShards.map((shardIndex) => {
  const worker = new Worker(getInboundQueueName(shardIndex), processInboundJob, {
    connection: redisWorkerConnection,
    prefix: getShardQueuePrefix(shardIndex),
    concurrency: INBOUND_CONCURRENCY,
    lockDuration: 120000,
    stalledInterval: 30000,
    maxStalledCount: 1,
  });

  worker.on('completed', (job) => {
    console.log(`[INBOUND WORKER s${shardIndex} COMPLETED] Job ${job.id}`);
  });

  worker.on('failed', async (job, err) => {
    console.error(
      `[INBOUND WORKER s${shardIndex} FAILED] Job ${job?.id} (Attempt ${job?.attemptsMade}/${job?.opts?.attempts}): ${err.message}`
    );
    const maxAttempts = job?.opts?.attempts || 3;
    if (job && (job.attemptsMade >= maxAttempts || err?.name === 'UnrecoverableError')) {
      await pushToDeadLetterQueue('inbound', job, err);
    }
  });

  worker.on('error', (err) => {
    console.error(`[INBOUND WORKER s${shardIndex} ERROR] ${err.message}`);
  });

  return worker;
});

export const inboundWorker = inboundWorkers[0];
export default inboundWorker;
