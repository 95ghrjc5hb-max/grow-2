import { Worker } from 'bullmq';
import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { decryptToken } from '../utils/tokenCrypto.js';
import { enqueueOutboundMessage } from '../services/queueService.js';
import { handleCustomerMessage, transcribeAudioWithGroq } from '../services/aiAgentService.js';
import { checkAndIncrementMetaUsage } from '../services/usageService.js';
import { getNotificationSettings } from '../services/settingsService.js';
import { createShopifyOrder } from '../services/shopifyService.js';
import { redisWorkerConnection } from '../config/queue.js';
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
  const { data, error } = await supabase.from('messages').insert(payload).select('id').single();
  if (!error) return data;

  if (
    error.message &&
    (error.message.includes('status') ||
      error.message.includes('image_url') ||
      error.message.includes('media_url') ||
      error.message.includes('media_type'))
  ) {
    const { status, image_url, media_url, media_type, ...minimalPayload } = payload;
    const retry = await supabase.from('messages').insert(minimalPayload).select('id').single();
    if (!retry.error) return retry.data;
    console.error('[MSG INSERT ERROR]', retry.error.message);
    return null;
  }

  console.error('[MSG INSERT ERROR]', error.message);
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
          message_count: (conv.message_count || 0) + 1,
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
        message_count: 1,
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

// --- Helper: Sync Order to Shopify (Reads from credentials JSONB) ---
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
    const rawAccessToken = shopifyInt.access_token || creds.access_token || creds.accessToken;
    const accessToken = rawAccessToken ? decryptToken(rawAccessToken) : null;
    const shopDomain =
      creds.shop_domain ||
      creds.shopDomain ||
      creds.shop ||
      shopifyInt.page_id;

    if (shopDomain && accessToken) {
      await createShopifyOrder(shopDomain, accessToken, orderData);
    }
  } catch (err) {
    console.warn('[SHOPIFY SYNC WARNING]:', err.message);
  }
};

// --- Helper: Resolve WhatsApp Audio URL from Media ID in Background ---
const resolveWhatsAppAudioUrl = async (orgId, integrationId, audioMediaId) => {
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

    if (!token) return null;

    const mediaRes = await fetch(`https://graph.facebook.com/v21.0/${audioMediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const mediaData = await mediaRes.json();
    return mediaData?.url || null;
  } catch (err) {
    console.error('[WHATSAPP AUDIO URL FETCH ERROR]:', err.message);
    return null;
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

      // If webhook passed a WhatsApp Media ID instead of an http URL, resolve the download URL first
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

    // Max 5MB rule check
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

    // Enforce 10MB limit (matches SQL bucket file_size_limit = 10485760)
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

// ─── INBOUND WORKER ──────────────────────────────────────────────────────────

export const inboundWorker = new Worker(
  'inbound-events',
  async (job) => {
    const {
      platform,
      orgId,
      integrationId,
      senderId,
      customerName,
      messageText,
      imageUrl,
      audioUrl,
      audioMediaId,
      platformMessageId,
    } = job.data;

    // 1. Idempotency Guard: Skip if this exact Meta message ID was already saved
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

    // 2. Persist Incoming Media (Audio or Image) to Supabase Storage FIRST so Inbox never blocks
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

    // 3. Get or Create Conversation Thread Immediately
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

    // 4. Save Incoming Customer Message Immediately (with media_url & media_type)
    const savedCustomerMsg = await insertMessageSafe({
      conversation_id: conv.id,
      org_id: orgId,
      sender: 'customer',
      content: initialDisplayContent,
      platform_message_id: platformMessageId || null,
      image_url: persistedImageUrl,
      media_url: mediaUrl,
      media_type: mediaType,
      status: 'received',
      created_at: new Date().toISOString(),
    });

    // 5. Fetch bot_configs ONCE (for Store Pause Guard AND bot_language for transcription)
    const { data: botConfig } = await supabase
      .from('bot_configs')
      .select('is_active, bot_language')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    const botLanguage = botConfig?.bot_language || 'auto';

    // 6. Non-blocking Transcription (runs AFTER message is saved in DB; updates transcript if available)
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

    // 7A. Overall Store Pause Guard
    if (botConfig && botConfig.is_active === false) {
      console.log(`[OVERALL PAUSE] Store AI is OFF (bot_configs.is_active=false) for org ${orgId}. Skipping bot reply.`);
      return { status: 'skipped', reason: 'overall_store_paused' };
    }

    // 7B. Single Customer Pause Guard
    if (conv.ai_active === false) {
      console.log(`[AI PAUSED] Bot is paused by human agent for conversation ${conv.id}. Skipping bot reply.`);
      return { status: 'skipped', reason: 'human_takeover_active' };
    }

    // 6. Fetch Store Products & Chat History
    const { data: products } = await supabase
      .from('products')
      .select('*')
      .eq('org_id', orgId);

    const { data: chatHistory } = await supabase
      .from('messages')
      .select('sender, content, created_at')
      .eq('conversation_id', conv.id)
      .order('created_at', { ascending: false })
      .limit(10);

    const conversationHistory = (chatHistory || []).reverse().map((m) => ({
      role: m.sender === 'customer' ? 'user' : 'assistant',
      content: m.content || '',
      direction: m.sender === 'customer' ? 'incoming' : 'outgoing',
      message: m.content || '',
    }));

    // 7. Check Usage Limits & Call AI Agent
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
      };
    } else {
     const currentDraft =
        conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
          ? conv.draft_order
          : {};

      aiResponse = await handleCustomerMessage({
        customerMessage: finalMessageText,
        orgId,
        storeProducts: products || [],
        conversationHistory,
        imageUrl: persistedImageUrl || imageUrl || null,
        draftOrder: currentDraft,
      });
    }

  // Persist Progressive Draft Cart with Multi-Product items (each item carries its own quantity)
    if (aiResponse && !aiResponse.orderData && aiResponse.draftOrder && typeof aiResponse.draftOrder === 'object') {
      try {
        const prev =
          conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
            ? conv.draft_order
            : {};
        const next = aiResponse.draftOrder;

        const pickValid = (nVal, pVal) => {
          if (nVal !== null && nVal !== undefined) {
            const s = String(nVal).trim();
            if (s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') return s;
          }
          return pVal || null;
        };

        const parseItemQty = (val, fallback = 1) => {
          if (typeof val === 'number' && Number.isFinite(val)) {
            const n = Math.floor(val);
            return n > 0 ? n : fallback;
          }
          const m = String(val ?? '').match(/\d+/);
          if (!m) return fallback;
          const n = parseInt(m[0], 10);
          return Number.isFinite(n) && n > 0 ? n : fallback;
        };

        const parseItemPrice = (val) => {
          if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
          const n = parseFloat(String(val ?? '').replace(/[^0-9.]/g, ''));
          return Number.isFinite(n) && n >= 0 ? n : 0;
        };

        // Normalize previous items (supports legacy single-item draft_order seamlessly)
        const prevItems =
          Array.isArray(prev.items) && prev.items.length > 0
            ? prev.items
            : (pickValid(prev.product_title, null)
                ? [{
                    product_title: pickValid(prev.product_title, null),
                    product_image: prev.product_image || null,
                    unit_price: 0,
                    quantity: parseItemQty(prev.product_quantity, 1),
                  }]
                : []);

        const prevByTitle = new Map(
          prevItems
            .filter((it) => it?.product_title)
            .map((it) => [String(it.product_title).toLowerCase().trim(), it])
        );

        let mergedItems = prevItems;

        if (Array.isArray(next.items) && next.items.length > 0) {
          const cleanedNextItems = next.items
            .map((it) => {
              const title = pickValid(it?.product_title || it?.name || it?.title, null);
              if (!title) return null;
              const prevSame = prevByTitle.get(title.toLowerCase());
              const img =
                typeof it?.product_image === 'string' && it.product_image.trim().startsWith('http')
                  ? it.product_image.trim()
                  : (prevSame?.product_image || null);
              const unitPrice = parseItemPrice(it?.unit_price ?? it?.price) || parseItemPrice(prevSame?.unit_price);
              const qty = parseItemQty(it?.quantity ?? it?.product_quantity, 1);
              return { product_title: title, product_image: img, unit_price: unitPrice, quantity: qty };
            })
            .filter(Boolean);

          if (cleanedNextItems.length > 0) {
            mergedItems = cleanedNextItems;
          }
        } else {
          // Backwards-compatible fallback if AI returns legacy single product_title
          const nextTitle = pickValid(next.product_title, null);
          if (nextTitle) {
            const prevSame = prevByTitle.get(nextTitle.toLowerCase());
            const img =
              typeof next.product_image === 'string' && next.product_image.trim().startsWith('http')
                ? next.product_image.trim()
                : (prevSame?.product_image || null);
            // If product changed, never inherit previous product's quantity (defaults cleanly to 1)
            const qty = parseItemQty(next.product_quantity, prevSame ? parseItemQty(prevSame.quantity, 1) : 1);
            mergedItems = [{ product_title: nextTitle, product_image: img, unit_price: parseItemPrice(prevSame?.unit_price), quantity: qty }];
          }
        }

        const mergedCustom = { ...(prev.custom_details || {}) };
        if (next.custom_details && typeof next.custom_details === 'object' && !Array.isArray(next.custom_details)) {
          Object.entries(next.custom_details).forEach(([k, v]) => {
            if (v !== null && v !== undefined) {
              const s = String(v).trim();
              if (s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') {
                mergedCustom[k] = s;
              }
            }
          });
        }

        const mergedDraft = {
          items: mergedItems,
          customer_name: pickValid(next.customer_name, prev.customer_name),
          phone_number: pickValid(next.phone_number, prev.phone_number),
          delivery_address: pickValid(next.delivery_address, prev.delivery_address),
          delivery_zone: pickValid(next.delivery_zone, prev.delivery_zone),
          custom_details: mergedCustom,
        };

        const hasMeaningfulDraft = Boolean(
          mergedDraft.items.length > 0 ||
          mergedDraft.customer_name ||
          mergedDraft.phone_number ||
          mergedDraft.delivery_address ||
          Object.keys(mergedDraft.custom_details).length > 0
        );

        if (hasMeaningfulDraft) {
          conv.draft_order = mergedDraft;
          await supabase
            .from('conversations')
            .update({
              draft_order: mergedDraft,
              draft_updated_at: new Date().toISOString(),
            })
            .eq('id', conv.id);
        }
      } catch (draftErr) {
        console.warn('[DRAFT CART SAVE WARN]:', draftErr.message);
      }
    }

    const isHandover = Boolean(aiResponse && aiResponse.handover);

    // 8. Send Handover Alert if Triggered
    if (isHandover) {
      await sendAlertToChannels(
        orgId,
        'notifyOnHandover',
        `🚨 *Human Assistance Requested!*\n*Platform:* ${platform.toUpperCase()}\n*Customer ID:* ${senderId}\n*Last Message:* "${finalMessageText}"\n\nPlease check the GROWCORE Unified Inbox to assist the customer.`
      );
    }

    let replyText =
      typeof aiResponse === 'string'
        ? aiResponse
        : aiResponse?.reply || 'Sorry, I could not process your request.';

    if (replyText) {
      replyText = replyText
        .replace(/•?\s*Image\s*\d*:\s*https?:\/\/\S+/gi, '')
        .replace(/https?:\/\/[^\s]+supabase\.co\/storage\S+/gi, '')
        .replace(/\n\s*\n\s*\n/g, '\n\n')
        .trim();
    }

   // 8.5 Pre-Reply Order Validation Gate: if AI tries to confirm an order with NO product, block BEFORE sending reply
    if (aiResponse && typeof aiResponse === 'object' && aiResponse.orderData) {
      const od = aiResponse.orderData;
      const sd =
        conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
          ? conv.draft_order
          : {};
      const isValidTitle = (v) => {
        if (typeof v !== 'string') return false;
        const s = v.trim();
        return Boolean(s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined');
      };

      const hasValidOrderProduct = Boolean(
        (Array.isArray(od.items) && od.items.some((it) => isValidTitle(it?.product_title || it?.name || it?.title))) ||
        isValidTitle(od.product_title) ||
        isValidTitle(od.product_name) ||
        isValidTitle(od.products) ||
        (Array.isArray(sd.items) && sd.items.some((it) => isValidTitle(it?.product_title || it?.name || it?.title))) ||
        isValidTitle(sd.product_title)
      );

      if (!hasValidOrderProduct) {
        console.warn(
          `[ORDER BLOCKED] Missing product in orderData and draft_order for conversation ${conv.id}. Asking customer to clarify.`
        );
        aiResponse.orderData = null;
        const isBangla = botLanguage === 'bn' || /[\u0980-\u09FF]/.test(finalMessageText || '');
        replyText = isBangla
          ? 'দুঃখিত, কোন প্রোডাক্টটি অর্ডার করতে চাচ্ছেন সেটি নিশ্চিত হতে পারিনি। দয়া করে প্রোডাক্টটির নাম অথবা ছবি পাঠাবেন?'
          : "I couldn't confirm which exact product you'd like to order. Could you please share the product name or a photo so I can finalize your order?";
      }
    }

    // 9. Enqueue Outbound Text Reply
    if (replyText) {
      const payload =
        platform === 'whatsapp'
          ? { type: 'text', text: { body: replyText } }
          : { text: replyText };

      const botPrimaryImage =
        typeof aiResponse === 'object' &&
        typeof aiResponse?.image_url === 'string' &&
        aiResponse.image_url.startsWith('http')
          ? aiResponse.image_url
          : (Array.isArray(aiResponse?.image_urls) &&
             typeof aiResponse.image_urls[0] === 'string' &&
             aiResponse.image_urls[0].startsWith('http')
              ? aiResponse.image_urls[0]
              : null);

      const savedMsg = await insertMessageSafe({
        conversation_id: conv.id,
        org_id: orgId,
        sender: 'bot',
        content: replyText,
        image_url: botPrimaryImage,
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

    // 10. Enqueue Product Images (supports 2-3 candidate options OR single exact product gallery, strictly DB-verified)
    const extractProdUrls = (p) => {
      const raw = p?.images || p?.image_url || '';
      if (Array.isArray(raw)) {
        return raw.map((u) => (typeof u === 'string' ? u : u?.src || u?.url || '').trim()).filter(Boolean);
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
          try {
            return JSON.parse(trimmed).map((u) => String(u).trim()).filter(Boolean);
          } catch {
            return [trimmed];
          }
        }
        return trimmed.split(',').map((u) => u.trim()).filter(Boolean);
      }
      return [];
    };

    const replyImagesList =
      typeof aiResponse === 'object' && Array.isArray(aiResponse?.image_urls)
        ? aiResponse.image_urls.filter((u) => typeof u === 'string' && u.startsWith('http'))
        : [];
    const replyImage = typeof aiResponse === 'object' ? aiResponse?.image_url : null;

    let imagesToSend = [];

    if (replyImagesList.length > 0) {
      // Multi-candidate clarification ("ei gular moddhe konta?") — max 3 DB-verified URLs
      const allValidStoreUrls = new Set((products || []).flatMap(extractProdUrls));
      imagesToSend = [...new Set(replyImagesList)]
        .filter((u) => allValidStoreUrls.has(u.trim()))
        .slice(0, 3);
   } else if (typeof replyImage === 'string' && replyImage.trim()) {
      // Single exact product match — send that product's gallery (max 6)
      const matchedProd = (products || []).find((p) => extractProdUrls(p).includes(replyImage.trim()));

      if (!matchedProd) {
        console.warn(`[IMAGE] AI returned image not found in store products, skipping: ${replyImage}`);
      } else {
        imagesToSend = extractProdUrls(matchedProd).slice(0, 6);
      }
    }

    for (let i = 0; i < imagesToSend.length; i++) {
      const cleanUrl = imagesToSend[i];
      if (cleanUrl && cleanUrl.startsWith('http')) {
        const imagePayload =
          platform === 'whatsapp'
            ? { type: 'image', image: { link: cleanUrl } }
            : {
                attachment: {
                  type: 'image',
                  payload: { url: cleanUrl, is_reusable: true },
                },
              };

        await enqueueOutboundMessage({
          platform,
          orgId,
          integrationId,
          recipientId: senderId,
          messagePayload: imagePayload,
          conversationId: conv.id,
          senderType: 'bot',
          isHandoverMessage: isHandover,
          priority: 2,
          delay: (i + 1) * 350,
        });
      }
    }

  // 11. Dynamic Order Creation (Multi-Product Cart + Draft-backed, NEVER falls back to products[0])
    if (aiResponse && aiResponse.orderData) {
      const orderData = aiResponse.orderData;
      const savedDraft =
        conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
          ? conv.draft_order
          : {};

      const parsePositiveInt = (val, fallback = 1) => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          const n = Math.floor(val);
          return n > 0 ? n : fallback;
        }
        const match = String(val ?? '').match(/\d+/);
        if (!match) return fallback;
        const n = parseInt(match[0], 10);
        return Number.isFinite(n) && n > 0 ? n : fallback;
      };

      const parseMoney = (val, fallback = 0) => {
        if (typeof val === 'number' && Number.isFinite(val)) return val;
        const cleaned = String(val ?? '').replace(/[^0-9.-]/g, '');
        const n = parseFloat(cleaned);
        return Number.isFinite(n) ? n : fallback;
      };

      const cleanRawValue = (val) => {
        if (val === null || val === undefined) return null;
        if (typeof val === 'object') return JSON.stringify(val);
        const str = String(val).trim();
        if (!str || str.toLowerCase() === 'null' || str.toLowerCase() === 'undefined') {
          return null;
        }
        return str;
      };

      // Exact match first, unique partial match only (never guesses among multiple matches)
      const resolveProdFromCatalog = (titleStr) => {
        if (!titleStr || !Array.isArray(products) || products.length === 0) return null;
        const targetLower = String(titleStr).toLowerCase().trim();
        const baseLower = targetLower.replace(/\s*\([^)]*\)\s*$/, '').trim();
        if (!baseLower) return null;

        const exact = products.find((p) => {
          const pName = String(p?.name || p?.title || '').toLowerCase().trim();
          return pName && (pName === targetLower || pName === baseLower);
        });
        if (exact) return exact;

        if (baseLower.length >= 2) {
          const partials = products.filter((p) => {
            const pName = String(p?.name || p?.title || '').toLowerCase().trim();
            return pName && (targetLower.includes(pName) || pName.includes(baseLower));
          });
          if (partials.length === 1) return partials[0];
        }
        return null;
      };

      const extractFirstImg = (prod) => {
        if (!prod) return null;
        const rawImg = prod.image_url || prod.images;
        let candidateImg = null;
        if (typeof rawImg === 'string') {
          candidateImg = rawImg.split(',')[0].trim();
        } else if (Array.isArray(rawImg) && rawImg.length > 0) {
          candidateImg = typeof rawImg[0] === 'string' ? rawImg[0] : rawImg[0]?.url || rawImg[0]?.src || null;
        }
        return typeof candidateImg === 'string' && candidateImg.startsWith('http') ? candidateImg : null;
      };

      // Build normalized multi-product items list (orderData.items -> savedDraft.items -> single title)
      const rawItemsSource =
        Array.isArray(orderData.items) && orderData.items.length > 0
          ? orderData.items
          : (Array.isArray(savedDraft.items) && savedDraft.items.length > 0 ? savedDraft.items : []);

      let normalizedItems = rawItemsSource
        .map((it) => {
          const title = cleanRawValue(it?.product_title || it?.name || it?.title);
          if (!title) return null;
          const qty = parsePositiveInt(it?.quantity ?? it?.product_quantity, 1);
          const catalogProd = resolveProdFromCatalog(title);
          let unitPrice = parseMoney(it?.unit_price ?? it?.price, 0);
          if (unitPrice <= 0 && catalogProd && catalogProd.price !== undefined && catalogProd.price !== null) {
            unitPrice = parseMoney(catalogProd.price, 0);
          }
          const lineTotal = unitPrice > 0 ? unitPrice * qty : parseMoney(it?.line_total, 0);
          const img =
            typeof it?.product_image === 'string' && it.product_image.trim().startsWith('http')
              ? it.product_image.trim()
              : extractFirstImg(catalogProd);
          return {
            product_title: title,
            product_image: img || null,
            unit_price: unitPrice,
            quantity: qty,
            line_total: lineTotal,
          };
        })
        .filter(Boolean);

      if (normalizedItems.length === 0) {
        const singleTitle =
          cleanRawValue(orderData.product_title) ||
          cleanRawValue(orderData.product_name) ||
          cleanRawValue(orderData.products) ||
          cleanRawValue(savedDraft.product_title);

        if (singleTitle) {
          const qty = parsePositiveInt(
            orderData.product_quantity ?? orderData.quantity ?? savedDraft.product_quantity,
            1
          );
          const catalogProd = resolveProdFromCatalog(singleTitle);
          const aiSub = parseMoney(orderData.subtotal, 0);
          let unitPrice = catalogProd?.price !== undefined && catalogProd?.price !== null
            ? parseMoney(catalogProd.price, 0)
            : (aiSub > 0 ? aiSub / qty : 0);
          if (unitPrice <= 0 && aiSub > 0) unitPrice = aiSub / qty;
          const lineTotal = unitPrice > 0 ? unitPrice * qty : aiSub;
          const img =
            (typeof orderData.product_image === 'string' && orderData.product_image.trim().startsWith('http')
              ? orderData.product_image.trim()
              : null) ||
            (typeof savedDraft.product_image === 'string' && savedDraft.product_image.trim().startsWith('http')
              ? savedDraft.product_image.trim()
              : null) ||
            extractFirstImg(catalogProd);

          normalizedItems = [
            {
              product_title: singleTitle,
              product_image: img || null,
              unit_price: unitPrice,
              quantity: qty,
              line_total: lineTotal,
            },
          ];
        }
      }

      if (normalizedItems.length === 0) {
        console.warn(`[ORDER BLOCKED] Empty normalizedItems for conversation ${conv.id}. Skipping order insert.`);
      } else {
        // Per-tenant atomic sequential Order ID (ORD-1, ORD-2, ...)
        let generatedOrderId = null;
        try {
          const { data: seqOrderId, error: seqErr } = await supabase.rpc('next_org_order_id', {
            p_org_id: orgId,
          });
          if (!seqErr && seqOrderId) {
            generatedOrderId = String(seqOrderId);
          } else if (seqErr) {
            console.error('[ORDER SEQ RPC ERROR]:', seqErr.message);
          }
        } catch (rpcErr) {
          console.error('[ORDER SEQ RPC EXCEPTION]:', rpcErr.message);
        }
        if (!generatedOrderId) {
          generatedOrderId = `ORD-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        }

        const finalCustomerName =
          cleanRawValue(orderData.customer_name) ||
          cleanRawValue(orderData.customerName) ||
          cleanRawValue(orderData.name) ||
          cleanRawValue(orderData.fullName) ||
          cleanRawValue(savedDraft.customer_name) ||
          customerName ||
          'Valued Customer';

        const rawPhone =
          cleanRawValue(orderData.phone_number) ||
          cleanRawValue(orderData.phone) ||
          cleanRawValue(orderData.customer_phone) ||
          cleanRawValue(savedDraft.phone_number);
        const finalPhone = rawPhone || (platform === 'whatsapp' ? senderId : null);

        const finalAddress =
          cleanRawValue(orderData.delivery_address) ||
          cleanRawValue(orderData.address) ||
          cleanRawValue(orderData.shipping_address) ||
          cleanRawValue(savedDraft.delivery_address) ||
          null;

        const finalProducts =
          normalizedItems.length === 1
            ? normalizedItems[0].product_title
            : normalizedItems.map((it) => `${it.quantity}x ${it.product_title}`).join(', ');
        const quantity = normalizedItems.reduce((sum, it) => sum + it.quantity, 0);
        const deliveryCharge = parseMoney(orderData.delivery_fee ?? orderData.delivery_charge, 0);
        const computedSubtotal = normalizedItems.reduce((sum, it) => sum + (it.line_total || 0), 0);
        const subtotal = computedSubtotal > 0 ? computedSubtotal : parseMoney(orderData.subtotal, 0);
        let finalTotal = subtotal > 0 ? subtotal + deliveryCharge : parseMoney(orderData.totalPrice ?? orderData.total_amount, 0);
        if (finalTotal === 0 && deliveryCharge > 0) {
          finalTotal = deliveryCharge;
        }

        const coreKeys = new Set([
          'customer_name', 'customerName', 'name', 'fullName',
          'phone_number', 'phone', 'customer_phone',
          'delivery_address', 'address', 'shipping_address',
          'product_quantity', 'quantity',
          'product_title', 'product_name', 'products', 'orderedProducts', 'items',
          'product_image', 'image_url',
          'subtotal', 'totalPrice', 'total_amount', 'amount',
          'delivery_fee', 'delivery_charge', 'delivery_zone', 'currency',
          'custom_details',
        ]);

        // Merge custom_details from savedDraft + orderData (never double-nested)
        const dynamicCustomDetails = {};
        if (savedDraft.custom_details && typeof savedDraft.custom_details === 'object') {
          Object.entries(savedDraft.custom_details).forEach(([key, value]) => {
            const cleaned = cleanRawValue(value);
            if (cleaned !== null) dynamicCustomDetails[key] = cleaned;
          });
        }
        if (
          orderData.custom_details &&
          typeof orderData.custom_details === 'object' &&
          !Array.isArray(orderData.custom_details)
        ) {
          Object.entries(orderData.custom_details).forEach(([key, value]) => {
            if (key === 'custom_details') return;
            const cleaned = cleanRawValue(value);
            if (cleaned !== null) {
              dynamicCustomDetails[key] = cleaned;
            }
          });
        }

        Object.entries(orderData).forEach(([key, value]) => {
          if (!coreKeys.has(key) && !(key in dynamicCustomDetails)) {
            const cleaned = cleanRawValue(value);
            if (cleaned !== null) {
              dynamicCustomDetails[key] = cleaned;
            }
          }
        });

        const finalProductImage =
          normalizedItems.find((it) => it.product_image)?.product_image ||
          (typeof orderData.product_image === 'string' && orderData.product_image.trim().startsWith('http')
            ? orderData.product_image.trim()
            : null);

        const { error: orderInsertErr } = await supabase.from('orders').insert([
          {
            org_id: orgId,
            order_id: generatedOrderId,
            customer_name: finalCustomerName,
            customer_phone: finalPhone,
            address: finalAddress,
            products: finalProducts,
            items: normalizedItems,
            product_image: finalProductImage,
            quantity,
            delivery_charge: deliveryCharge,
            total_amount: finalTotal,
            channel: platform,
            status: 'pending',
            custom_details: dynamicCustomDetails,
          },
        ]);

        if (orderInsertErr) {
          console.error('[ORDER INSERT ERROR]:', orderInsertErr.message);
        } else {
          // Reset draft cart to empty object {} after successful order creation
          conv.draft_order = {};
          await supabase
            .from('conversations')
            .update({ draft_order: {}, draft_updated_at: null })
            .eq('id', conv.id);

          try {
            await syncOrderToShopify(orgId, {
              ...orderData,
              product_title: finalProducts,
              product_quantity: quantity,
              items: normalizedItems,
              order_id: generatedOrderId,
              delivery_charge: deliveryCharge,
              totalPrice: finalTotal,
            });
          } catch (shopifyErr) {
            console.warn('[SHOPIFY SYNC WARNING]:', shopifyErr.message);
          }

          try {
            const alertMsg = `🛍️ New Order Received (${platform.toUpperCase()})!\n🆔 Order: ${generatedOrderId}\n👤 Customer: ${finalCustomerName}\n📞 Phone: ${finalPhone || 'N/A'}\n📦 Items: ${finalProducts} (Qty: ${quantity})\n🚚 Delivery: ${deliveryCharge}\n💰 Total: ${finalTotal}`;
            await sendAlertToChannels(orgId, 'notifyOnOrderUpdate', alertMsg);
          } catch (alertErr) {
            console.warn('[ALERT CHANNELS WARNING]:', alertErr.message);
          }
        }
      }
    }

    return { status: 'processed', senderId };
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