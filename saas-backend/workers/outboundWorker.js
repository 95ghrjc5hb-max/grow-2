// saas-backend/workers/outboundWorker.js
import { Worker, UnrecoverableError, DelayedError } from 'bullmq';
import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { decryptToken } from '../utils/tokenCrypto.js';
import {
  QUEUE_SHARD_COUNT,
  getOutboundQueueName,
  getShardQueuePrefix,
  pushToDeadLetterQueue,
  redisConnection,
  redisWorkerConnection,
} from '../config/queue.js';
import {
  getBotConfigCached,
  getIntegrationByIdCached,
  invalidateIntegrationCache,
  getConversationAiActiveCached,
} from '../services/cacheService.js';
import {
  checkOutboundRateLimit,
  setOutboundChannelCooldown,
  getAssignedShardIndices,
} from '../services/rateLimitService.js';

const OUTBOUND_CONCURRENCY = Math.min(
  Math.max(Number.parseInt(process.env.OUTBOUND_WORKER_CONCURRENCY || '20', 10) || 20, 1),
  150
);

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const PERMANENT_META_ERROR_CODES = new Set([
  131047, 131030, 131031, 132000, 131026, 131051, 131042, 10, 200,
]);

const AUTH_ERROR_CODES = new Set([190, 191, 102]);
const RETRYABLE_META_ERROR_CODES = new Set([130429, 80007, 4, 17, 32, 613]);
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function getIntegrationField(integration, keys) {
  if (!integration) return null;
  for (const k of keys) {
    if (integration[k] !== undefined && integration[k] !== null && integration[k] !== '') {
      return integration[k];
    }
  }
  const creds = integration.credentials || {};
  for (const k of keys) {
    if (creds[k] !== undefined && creds[k] !== null && creds[k] !== '') {
      return creds[k];
    }
  }
  return null;
}

function normalizeMessengerPayload(messagePayload) {
  if (!messagePayload) return { text: '' };
  if (typeof messagePayload === 'string') return { text: messagePayload };
  if (typeof messagePayload.text === 'string') return { text: messagePayload.text };
  if (messagePayload.text?.body) return { text: messagePayload.text.body };
  if (messagePayload.type === 'image' && messagePayload.image?.link) {
    return {
      attachment: {
        type: 'image',
        payload: { url: messagePayload.image.link, is_reusable: true },
      },
    };
  }
  if (messagePayload.type === 'video' && messagePayload.video?.link) {
    return {
      attachment: {
        type: 'video',
        payload: { url: messagePayload.video.link, is_reusable: true },
      },
    };
  }
  if (messagePayload.type === 'audio' && messagePayload.audio?.link) {
    return {
      attachment: {
        type: 'audio',
        payload: { url: messagePayload.audio.link, is_reusable: true },
      },
    };
  }
  if (messagePayload.type === 'file' && messagePayload.file?.link) {
    return {
      attachment: {
        type: 'file',
        payload: { url: messagePayload.file.link, is_reusable: true },
      },
    };
  }
  if (messagePayload.attachment) return messagePayload;
  if (messagePayload.template) return messagePayload;
  return messagePayload;
}

function normalizeWhatsAppPayload(messagePayload) {
  if (!messagePayload) return { type: 'text', text: { body: '' } };
  if (messagePayload.type) return messagePayload;
  if (typeof messagePayload === 'string') return { type: 'text', text: { body: messagePayload } };
  if (typeof messagePayload.text === 'string') return { type: 'text', text: { body: messagePayload.text } };
  if (messagePayload.text?.body) return { type: 'text', text: { body: messagePayload.text.body } };
  if (messagePayload.template) return { type: 'template', template: messagePayload.template };
  return messagePayload;
}

async function markIntegrationNeedsReauth(orgId, integrationId, platform, integration, reason) {
  try {
    const { error } = await supabase
      .from('integrations')
      .update({ status: 'needs_reauth', updated_at: new Date().toISOString() })
      .eq('org_id', orgId)
      .eq('id', integrationId);

    if (error) {
      console.error(`[AUTH] DB warning while marking needs_reauth for ${integrationId}: ${error.message}`);
    } else {
      console.error(`[AUTH] Integration ${integrationId} marked needs_reauth: ${reason}`);
    }

    const channelIds = [
      getIntegrationField(integration, ['page_id', 'pageId']),
      getIntegrationField(integration, ['phone_number_id', 'phoneNumberId']),
      getIntegrationField(integration, ['ig_user_id', 'igUserId', 'instagram_id']),
    ].filter(Boolean);

    await invalidateIntegrationCache(orgId, integrationId, platform, channelIds);
  } catch (e) {
    console.error(`[AUTH] Failed to mark needs_reauth: ${e.message}`);
  }
}

async function updateOutboundMessageStatus(messageId, patch) {
  if (!messageId) return;
  try {
    const { error } = await supabase.from('messages').update(patch).eq('id', messageId);
    if (error && patch.platform_message_id) {
      await supabase
        .from('messages')
        .update({ platform_message_id: patch.platform_message_id })
        .eq('id', messageId);
    }
  } catch (e) {
    console.error(`[MSG-STATUS] Failed to update ${messageId}: ${e.message}`);
  }
}

async function checkAlreadySent(messageId, isRetry) {
  if (!messageId) return null;

  // 1. Fast Redis idempotency marker (zero DB read on normal first attempts)
  try {
    const cachedId = await redisConnection.get(`out:sent:${messageId}`);
    if (cachedId) return { providerMessageId: cachedId };
  } catch {}

  // 2. DB fallback on retries in case Redis restarted mid-flight
  if (!isRetry) return null;

  try {
    const { data, error } = await supabase
      .from('messages')
      .select('status, platform_message_id, provider_message_id')
      .eq('id', messageId)
      .maybeSingle();

    if (error || !data) return null;
    const existingProviderId = data.platform_message_id || data.provider_message_id;
    if ((data.status === 'sent' || data.status === 'delivered' || data.status === 'read') && existingProviderId) {
      return { providerMessageId: existingProviderId };
    }
    return null;
  } catch {
    return null;
  }
}

// ─── CORE OUTBOUND PROCESSOR ─────────────────────────────────────────────────

async function processOutboundJob(job, token) {
  const {
    platform,
    orgId,
    integrationId,
    recipientId,
    messagePayload,
    messageId,
    conversationId,
    senderType = 'bot',
    mediaType = 'text',
    isHandoverMessage = false,
    bypassHumanTakeover = false,
  } = job.data;

  if (!platform || !orgId || !integrationId || !recipientId || !messagePayload) {
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Missing required job parameters' });
    throw new UnrecoverableError(
      `Missing job data: platform=${platform} orgId=${orgId} integrationId=${integrationId} recipientId=${recipientId}`
    );
  }

  // 1. Fast Idempotency Check
  const alreadySent = await checkAlreadySent(messageId, (job.attemptsMade || 0) > 0);
  if (alreadySent) {
    console.log(`[OUTBOUND] Job ${job.id} already sent (${alreadySent.providerMessageId}), skipping.`);
    return { status: 'already_sent', providerMessageId: alreadySent.providerMessageId, platform };
  }

  // 2. Redis-Backed Pre-Send Pause Guards (zero DB hit on cache warm)
  const shouldCheckPause = !bypassHumanTakeover && senderType === 'bot' && !isHandoverMessage;
  if (shouldCheckPause) {
    const [botConfig, convAiActive] = await Promise.all([
      getBotConfigCached(orgId),
      conversationId ? getConversationAiActiveCached(orgId, conversationId) : Promise.resolve(true),
    ]);

    if (botConfig && botConfig.is_active === false) {
      await updateOutboundMessageStatus(messageId, { status: 'skipped', error: 'Overall store AI paused' });
      return { status: 'skipped_overall_pause', orgId };
    }

    if (convAiActive === false) {
      await updateOutboundMessageStatus(messageId, { status: 'skipped', error: 'Human takeover active' });
      return { status: 'skipped_human_takeover', conversationId };
    }
  }

  // 3. 3-Tier Redis Rate Limit (Per-Org, Per-Channel, Per-Customer)
  const rateCheck = await checkOutboundRateLimit({
    orgId,
    platform,
    integrationId,
    recipientId,
    mediaType,
  });

  if (!rateCheck.allowed && token) {
    const jitter = Math.floor(Math.random() * 300);
    await job.moveToDelayed(Date.now() + rateCheck.retryAfterMs + jitter, token);
    throw new DelayedError();
  }

  // 4. Fetch Cached Integration Credentials
  let integration = null;
  try {
    integration = await getIntegrationByIdCached(orgId, integrationId);
  } catch (dbError) {
    console.error(`[OUTBOUND] Transient DB error for Org:${orgId} Integration:${integrationId}: ${dbError.message}`);
    throw new Error(`DB_FETCH_FAILED: ${dbError.message}`);
  }

  const rawAccessToken = getIntegrationField(integration, ['access_token', 'accessToken', 'apiKey']);
  let accessToken = null;
  try {
    accessToken = rawAccessToken ? decryptToken(rawAccessToken) : null;
  } catch (decErr) {
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Token decryption failed' });
    throw new UnrecoverableError(`Token decryption failed for Integration ${integrationId}`);
  }

  if (!integration || !accessToken) {
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Integration or credentials missing' });
    throw new UnrecoverableError(`Integration ${integrationId} missing or has no token`);
  }

  if (
    integration.status === 'disconnected' ||
    integration.status === 'needs_reauth' ||
    integration.is_connected === false
  ) {
    const stateReason = integration.status || 'disconnected';
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: `Integration ${stateReason}` });
    throw new UnrecoverableError(`Integration ${integrationId} is ${stateReason}`);
  }

  const expiresAt = getIntegrationField(integration, ['token_expires_at', 'tokenExpiresAt']);
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
    await markIntegrationNeedsReauth(orgId, integrationId, platform, integration, `Access token expired at ${expiresAt}`);
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Access token expired' });
    throw new UnrecoverableError(`Access token expired for Integration ${integrationId}`);
  }

  let endpoint = '';
  let requestPayload = {};

  // 5. Platform & Dual-Auth Endpoint Construction
  if (platform === 'whatsapp') {
    const phoneNumberId = getIntegrationField(integration, [
      'phone_number_id',
      'phoneNumberId',
      'phone_number_ID',
      'page_id',
      'pageId',
    ]);

    if (!phoneNumberId) {
      await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Missing phone_number_id' });
      throw new UnrecoverableError(`WhatsApp Integration ${integrationId} is missing phone_number_id`);
    }

    endpoint = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
    requestPayload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipientId,
      ...normalizeWhatsAppPayload(messagePayload),
    };
  } else if (platform === 'messenger') {
    const pageId = getIntegrationField(integration, ['page_id', 'pageId']);
    if (!pageId) {
      await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Missing page_id' });
      throw new UnrecoverableError(`Messenger Integration ${integrationId} is missing page_id`);
    }

    endpoint = `https://graph.facebook.com/v21.0/${pageId}/messages`;
    requestPayload = {
      recipient: { id: recipientId },
      message: normalizeMessengerPayload(messagePayload),
    };
  } else if (platform === 'instagram') {
    const authType = getIntegrationField(integration, ['auth_type', 'authType']);
    const igUserId = getIntegrationField(integration, [
      'ig_user_id',
      'igUserId',
      'instagram_id',
      'instagramId',
      'account_id',
      'accountId',
    ]);
    const pageId = getIntegrationField(integration, ['page_id', 'pageId']);

    const isDirectIgToken =
      accessToken.startsWith('IG') || (accessToken.length < 180 && !accessToken.startsWith('EAA'));

    if (authType === 'instagram_login' || isDirectIgToken || (!pageId && igUserId)) {
      const targetIgId = igUserId || pageId || 'me';
      endpoint = `https://graph.instagram.com/v21.0/${targetIgId}/messages`;
      requestPayload = {
        recipient: { id: recipientId },
        message: normalizeMessengerPayload(messagePayload),
      };
    } else {
      if (!pageId) {
        await updateOutboundMessageStatus(messageId, { status: 'failed', error: 'Missing page_id' });
        throw new UnrecoverableError(`Instagram (Facebook Login) Integration ${integrationId} is missing page_id`);
      }
      endpoint = `https://graph.facebook.com/v21.0/${pageId}/messages`;
      requestPayload = {
        recipient: { id: recipientId },
        message: normalizeMessengerPayload(messagePayload),
      };
    }
  } else {
    await updateOutboundMessageStatus(messageId, { status: 'failed', error: `Unsupported platform: ${platform}` });
    throw new UnrecoverableError(`Unsupported platform: ${platform}`);
  }

  // 6. Dispatch to Meta Graph API
  try {
    const response = await axios.post(endpoint, requestPayload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 10000,
    });

    const providerMessageId = response.data?.messages?.[0]?.id || response.data?.message_id || null;
    console.log(
      `[OUTBOUND SUCCESS] [${platform.toUpperCase()}] Org:${orgId} Type:${mediaType} Job:${job.id} | ProviderMsgId:${providerMessageId}`
    );

    if (messageId) {
      await redisConnection
        .set(`out:sent:${messageId}`, providerMessageId || 'sent', 'EX', 86400)
        .catch(() => {});

      await updateOutboundMessageStatus(messageId, {
        status: 'sent',
        platform_message_id: providerMessageId,
        provider_message_id: providerMessageId,
        sent_at: new Date().toISOString(),
      });
    }

    return { status: 'sent', providerMessageId, platform };
  } catch (error) {
    const metaError = error.response?.data?.error;
    const errorCode = metaError?.code;
    const errorSubcode = metaError?.error_subcode;
    const httpStatus = error.response?.status;
    const retryAfterHeader =
      error.response?.headers?.['retry-after'] || error.response?.headers?.['Retry-After'];

    console.error(
      `[OUTBOUND ERROR] Job ${job.id} failed. HTTP ${httpStatus || 'NET_ERR'} | Meta Code: ${errorCode} | Subcode: ${errorSubcode} | Retry-After: ${retryAfterHeader || 'N/A'} | Msg: ${metaError?.message || error.message}`
    );

    // A. AUTH ERROR
    if (AUTH_ERROR_CODES.has(errorCode) || httpStatus === 401 || httpStatus === 403) {
      await markIntegrationNeedsReauth(
        orgId,
        integrationId,
        platform,
        integration,
        `Meta ${errorCode || httpStatus}: ${metaError?.message || error.message}`
      );
      await updateOutboundMessageStatus(messageId, {
        status: 'failed',
        error: `Auth failed: ${metaError?.message || error.message}`,
      });
      throw new UnrecoverableError(
        `Auth failed for Integration ${integrationId}: ${metaError?.message || error.message}`
      );
    }

    // B. PERMANENT ERROR
    if (PERMANENT_META_ERROR_CODES.has(errorCode)) {
      await updateOutboundMessageStatus(messageId, {
        status: 'failed',
        error: `Permanent (${errorCode}): ${metaError?.message}`,
      });
      throw new UnrecoverableError(`Permanent Meta Error ${errorCode}: ${metaError?.message}`);
    }

    // C. RETRYABLE RATE LIMIT / 5xx / NETWORK ERROR
    const isRateLimited = httpStatus === 429 || RETRYABLE_META_ERROR_CODES.has(errorCode);
    if (isRateLimited) {
      const retrySec = Number.parseInt(String(retryAfterHeader || ''), 10);
      const cooldownMs = Number.isFinite(retrySec) && retrySec > 0 ? retrySec * 1000 : 5000;
      await setOutboundChannelCooldown({ orgId, platform, integrationId, cooldownMs });
    }

    if (
      isRateLimited ||
      RETRYABLE_HTTP_STATUS.has(httpStatus) ||
      error.code === 'ECONNABORTED' ||
      error.code === 'ETIMEDOUT' ||
      error.code === 'ECONNRESET' ||
      !error.response
    ) {
      if (job.attemptsMade + 1 >= (job.opts?.attempts || 4)) {
        await updateOutboundMessageStatus(messageId, {
          status: 'failed',
          error: `Max retries exhausted: ${metaError?.message || error.message}`,
        });
      }
      throw new Error(
        `Retryable Meta Error: HTTP ${httpStatus} Code ${errorCode} - ${metaError?.message || error.message}`
      );
    }

    // D. 400 / 404 Bad Request
    if (httpStatus === 400 || httpStatus === 404) {
      await updateOutboundMessageStatus(messageId, {
        status: 'failed',
        error: metaError?.message || error.message,
      });
      throw new UnrecoverableError(`Invalid request (${httpStatus}): ${metaError?.message || error.message}`);
    }

    throw new Error(`Meta Dispatch Error: ${errorCode} | HTTP ${httpStatus} | ${metaError?.message || error.message}`);
  }
}

// ─── SHARD-AWARE WORKER POOL ─────────────────────────────────────────────────

const assignedShards = getAssignedShardIndices(QUEUE_SHARD_COUNT);

export const outboundWorkers = assignedShards.map((shardIndex) => {
  const worker = new Worker(getOutboundQueueName(shardIndex), processOutboundJob, {
    connection: redisWorkerConnection,
    prefix: getShardQueuePrefix(shardIndex),
    concurrency: OUTBOUND_CONCURRENCY,
  });

  worker.on('completed', (job) => {
    console.log(`[OUTBOUND WORKER s${shardIndex} COMPLETED] Job ${job.id}`);
  });

  worker.on('failed', async (job, err) => {
    console.error(
      `[OUTBOUND WORKER s${shardIndex} FAILED] Job ${job?.id} (Attempt ${job?.attemptsMade}/${job?.opts?.attempts}): ${err.message}`
    );
    const maxAttempts = job?.opts?.attempts || 4;
    if (job && (job.attemptsMade >= maxAttempts || err?.name === 'UnrecoverableError')) {
      await pushToDeadLetterQueue('outbound', job, err);
    }
  });

  worker.on('error', (err) => {
    console.error(`[OUTBOUND WORKER s${shardIndex} ERROR] ${err.message}`);
  });

  return worker;
});

export const outboundWorker = outboundWorkers[0];
export default outboundWorker;
