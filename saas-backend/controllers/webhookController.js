// saas-backend/controllers/webhookController.js
import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import { enqueueInboundEvent } from '../services/queueService.js';
import {
  getIntegrationByChannel,
  invalidateChannelCache,
  enqueueWhatsAppStatusUpdate,
} from '../services/cacheService.js';

const SAFE_DOMAIN_REGEX = /^[a-z0-9][a-z0-9.-]{1,253}[a-z0-9]$/i;
const WEBHOOK_DEDUP_TTL_SEC = 86400; // 24h

// ─── 1. VERIFY (GET) ───
export const verifyMetaWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN;

  if (mode === 'subscribe' && expectedToken && typeof token === 'string') {
    const tokenBuf = Buffer.from(token, 'utf8');
    const expBuf = Buffer.from(expectedToken, 'utf8');
    if (tokenBuf.length === expBuf.length && crypto.timingSafeEqual(tokenBuf, expBuf)) {
      console.log('[WEBHOOK VERIFIED]');
      return res.status(200).send(challenge);
    }
  }
  return res.sendStatus(403);
};
export const verifyWebhook = verifyMetaWebhook;

// ─── 2. HMAC — Dual secret with timingSafeEqual ───
function verifyHmacSignature(req) {
  const signature = req.headers['x-hub-signature-256'];
  if (!signature || typeof signature !== 'string') return false;
  const parts = signature.split('=');
  const signatureHash = parts[1];
  if (!signatureHash) return false;

  const secrets = [process.env.META_APP_SECRET, process.env.INSTAGRAM_APP_SECRET].filter(Boolean);
  if (secrets.length === 0) return false;

  const rawPayload = req.rawBody
    ? Buffer.from(req.rawBody)
    : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
  const sigBuf = Buffer.from(signatureHash, 'utf8');

  for (const secret of secrets) {
    const expectedHash = crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');
    const expBuf = Buffer.from(expectedHash, 'utf8');
    if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
      return true;
    }
  }
  return false;
}

// ─── 3. REDIS-ONLY ATOMIC DEDUP (Zero Postgres writes on webhook hot path) ───
function buildDedupKey(platform, mid) {
  const hash = crypto.createHash('sha256').update(String(mid)).digest('hex').slice(0, 32);
  return `wh:dedup:${platform}:${hash}`;
}

async function checkAndMarkProcessed(platform, mid) {
  if (!mid) return false;
  try {
    const result = await redisConnection.set(
      buildDedupKey(platform, mid),
      '1',
      'EX',
      WEBHOOK_DEDUP_TTL_SEC,
      'NX'
    );
    return result !== 'OK';
  } catch (e) {
    // Fail-open on transient Redis hiccup; worker DB idempotency guards against duplicates
    console.warn('[WEBHOOK DEDUP WARN]:', e.message);
    return false;
  }
}

async function unmarkProcessed(platform, mid) {
  if (!mid) return;
  try {
    await redisConnection.del(buildDedupKey(platform, mid));
  } catch {}
}

// ─── 4. CACHED INTEGRATION LOOKUP ───
async function findIntegrationForPageObject(candidateIds) {
  const messengerInt = await getIntegrationByChannel('messenger', candidateIds);
  if (messengerInt) return messengerInt;
  return getIntegrationByChannel('instagram', candidateIds);
}

// ─── 5. MAIN HANDLER — THIN, ZERO-DB HOT PATH, 200 ACK FIRST ───
export const handleMetaWebhook = async (req, res) => {
  if (!req.headers['x-hub-signature-256']) {
    return res.status(401).json({ error: 'Missing x-hub-signature-256' });
  }
  if (!verifyHmacSignature(req)) {
    return res.status(403).json({ error: 'Invalid HMAC signature' });
  }

  // Always ACK immediately (never return 429 to Meta webhooks)
  res.status(200).send('EVENT_RECEIVED');

  const body = req.body;
  if (!body || typeof body !== 'object') return;

  try {
    // A. WHATSAPP
    if (body.object === 'whatsapp_business_account') {
      for (const entry of body.entry || []) {
        const wabaId = entry.id;
        for (const change of entry.changes || []) {
          if (change.field !== 'messages') continue;
          const value = change.value || {};
          const phoneNumberId = value.metadata?.phone_number_id;

          // Offload delivery/read/failed statuses to Redis batch buffer (zero DB calls here)
          if (Array.isArray(value.statuses) && value.statuses.length > 0) {
            for (const st of value.statuses) {
              if (!st?.id || !st?.status || st.status === 'sent') continue;
              const errMsg =
                st.status === 'failed' && st.errors?.[0]
                  ? st.errors[0].title || st.errors[0].message || 'WhatsApp delivery failed'
                  : null;
              await enqueueWhatsAppStatusUpdate({ id: st.id, status: st.status, error: errMsg });
            }
          }

          const messages = value.messages;
          if (!Array.isArray(messages) || messages.length === 0) continue;

          const integration = await getIntegrationByChannel('whatsapp', [phoneNumberId, wabaId]);
          if (!integration) {
            console.warn(`[DROPPED] No WhatsApp integration for ${phoneNumberId}`);
            continue;
          }

          for (const msg of messages) {
            const platformMessageId = msg.id || null;
            const replyToMessageId = msg.context?.id || null;
            if (await checkAndMarkProcessed('whatsapp', platformMessageId)) continue;

            const senderId = msg.from;
            if (!senderId) {
              await unmarkProcessed('whatsapp', platformMessageId);
              continue;
            }

            const contactName =
              value.contacts?.find((c) => c.wa_id === senderId)?.profile?.name || `+${senderId}`;
            let messageText = '';
            let imageUrl = null;
            let audioMediaId = null;
            let audioUrl = null;

            if (msg.type === 'text') messageText = msg.text?.body || '';
            else if (msg.type === 'audio' || msg.type === 'voice') {
              audioMediaId = msg.audio?.id || msg.voice?.id || null;
            } else if (msg.type === 'image') {
              messageText = msg.image?.caption || '[Image]';
              imageUrl = msg.image?.link || msg.image?.url || msg.image?.id || null;
            } else if (msg.type === 'video') messageText = msg.video?.caption || '[Video]';
            else if (msg.type === 'document') messageText = msg.document?.caption || '[Document]';
            else if (msg.type === 'location') {
              messageText = `[Location] ${msg.location?.latitude},${msg.location?.longitude}`;
            } else if (msg.type === 'contacts') messageText = '[Contact shared]';
            else if (msg.type === 'sticker') messageText = '[Sticker]';
            else if (msg.type === 'button') {
              messageText = msg.button?.text || msg.button?.payload || '';
            } else if (msg.type === 'interactive') {
              const inter = msg.interactive || {};
              messageText =
                inter.button_reply?.title ||
                inter.list_reply?.title ||
                inter.button_reply?.id ||
                inter.list_reply?.id ||
                '[Interactive]';
            } else {
              messageText = `[${msg.type || 'message'}]`;
            }

            if (!messageText && !audioMediaId && !imageUrl) {
              await unmarkProcessed('whatsapp', platformMessageId);
              continue;
            }

            try {
              await enqueueInboundEvent({
                platform: 'whatsapp',
                orgId: integration.org_id,
                integrationId: integration.id,
                senderId,
                customerName: contactName,
                messageText,
                imageUrl,
                audioUrl,
                audioMediaId,
                platformMessageId,
                replyToMessageId,
                rawEvent: { entryId: entry.id, field: change.field },
              });
            } catch (e) {
              console.error('[ENQUEUE FAIL] WhatsApp, unmarking for retry:', e.message);
              await unmarkProcessed('whatsapp', platformMessageId);
            }
          }
        }
      }
      return;
    }

    // B. MESSENGER / INSTAGRAM
    if (body.object === 'page' || body.object === 'instagram') {
      const isInstagramObject = body.object === 'instagram';
      for (const entry of body.entry || []) {
        const entryId = entry.id;
        let events = [];
        if (Array.isArray(entry.messaging)) {
          events = entry.messaging;
        } else if (Array.isArray(entry.changes)) {
          events = entry.changes
            .filter((c) => c.field === 'messages' && c.value)
            .map((c) => c.value);
        }
        if (events.length === 0) continue;

        for (const evt of events) {
          // Drop noise immediately in RAM (echoes, read receipts, delivery receipts, reactions)
          if (evt.delivery || evt.read || evt.reaction || evt.message?.is_echo) continue;
          if (!evt.message && !evt.postback) continue;

          const senderId = evt.sender?.id;
          const recipientId = evt.recipient?.id;
          if (!senderId) continue;

          const dedupPlatform = isInstagramObject ? 'instagram' : 'messenger';
          const platformMessageId = evt.message?.mid || evt.postback?.mid || null;
          const replyToMessageId = evt.message?.reply_to?.mid || null;
          if (platformMessageId && (await checkAndMarkProcessed(dedupPlatform, platformMessageId))) {
            continue;
          }

          let messageText =
            evt.message?.text ||
            evt.postback?.title ||
            evt.postback?.payload ||
            evt.message?.quick_reply?.payload ||
            '';

          const attachments = Array.isArray(evt.message?.attachments)
            ? evt.message.attachments
            : [];
          const imageAtt = attachments.find((a) => a.type === 'image');
          const imageUrl = imageAtt?.payload?.url || null;
          const audioAtt = attachments.find((a) => a.type === 'audio');
          const audioUrl = audioAtt?.payload?.url || null;
          const videoAtt = attachments.find((a) => a.type === 'video');

          if (!messageText && !imageUrl && !audioUrl && !videoAtt) {
            if (attachments.length > 0) {
              messageText = `[${attachments[0].type}]`;
            } else {
              await unmarkProcessed(dedupPlatform, platformMessageId);
              continue;
            }
          }
          if (videoAtt && !messageText) messageText = '[Video]';

          let integration = null;
          let targetPlatform = 'messenger';

          if (isInstagramObject) {
            integration = await getIntegrationByChannel('instagram', [recipientId, entryId]);
            targetPlatform = 'instagram';
          } else {
            integration = await findIntegrationForPageObject([recipientId, entryId]);
            if (integration) targetPlatform = integration.platform;
          }

          if (!integration) {
            console.warn(`[DROPPED] No integration for recipient=${recipientId} entry=${entryId}`);
            await unmarkProcessed(dedupPlatform, platformMessageId);
            continue;
          }

          try {
            await enqueueInboundEvent({
              platform: targetPlatform,
              orgId: integration.org_id,
              integrationId: integration.id,
              senderId,
              customerName: senderId,
              messageText,
              imageUrl,
              audioUrl,
              audioMediaId: null,
              platformMessageId,
              replyToMessageId,
              rawEvent: { entryId },
            });
          } catch (e) {
            console.error('[ENQUEUE FAIL] Messenger/IG, unmarking:', e.message);
            await unmarkProcessed(dedupPlatform, platformMessageId);
          }
        }
      }
    }
  } catch (err) {
    console.error('[WEBHOOK CONTROLLER ERROR]:', err.message);
  }
};
export const handleWebhook = handleMetaWebhook;

// ─── 6. GDPR (Shopify Mandatory Webhooks) ───
export const handleCustomerDataRequest = async (req, res) => {
  try {
    console.log('[GDPR] Customer data request received');
    return res.status(200).json({ success: true });
  } catch {
    return res.status(200).send('OK');
  }
};

export const handleCustomerRedact = async (req, res) => {
  try {
    console.log('[GDPR] Customer redact received');
    return res.status(200).json({ success: true });
  } catch {
    return res.status(200).send('OK');
  }
};

export const handleShopRedact = async (req, res) => {
  try {
    const rawDomain = String(req.body?.shop_domain || req.body?.shopDomain || '')
      .trim()
      .toLowerCase();

    console.log(`[GDPR] Shop redact for ${rawDomain}`);

    if (rawDomain && SAFE_DOMAIN_REGEX.test(rawDomain)) {
      const { data: matches } = await supabase
        .from('integrations')
        .select('id, platform, page_id, credentials')
        .or(
          `page_id.eq.${rawDomain},credentials->>shop_domain.eq.${rawDomain},credentials->>shopDomain.eq.${rawDomain},credentials->>shop.eq.${rawDomain}`
        );

      for (const integ of matches || []) {
        const cleanedCreds = integ.credentials ? { ...integ.credentials } : {};
        delete cleanedCreds.access_token;
        delete cleanedCreds.accessToken;
        delete cleanedCreds.apiKey;

        await supabase
          .from('integrations')
          .update({
            status: 'disconnected',
            is_connected: false,
            access_token: null,
            credentials: cleanedCreds,
            updated_at: new Date(),
          })
          .eq('id', integ.id);

        await invalidateChannelCache(integ.platform || 'shopify', [rawDomain, integ.page_id]);
      }
    }

    return res.status(200).json({ success: true });
  } catch (e) {
    console.error('[GDPR Error] Shop Redact:', e.message);
    return res.status(200).send('OK');
  }
};
