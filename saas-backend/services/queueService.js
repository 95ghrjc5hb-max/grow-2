import crypto from 'node:crypto';
import {
  inboundQueue,
  outboundQueue,
  abandonedCartQueue,
  redisConnection,
} from '../config/queue.js';

const VALID_PLATFORMS = ['whatsapp', 'messenger', 'instagram'];

// Coalesces rapid bursts into 1 LLM call (longer grace window for uncaptioned photos/audio)
const INBOUND_BURST_WINDOW_MS = Math.min(
  Math.max(Number(process.env.INBOUND_BURST_MS ?? 3000) || 0, 0),
  10000
);
const INBOUND_MEDIA_BURST_WINDOW_MS = Math.min(
  Math.max(
    Number(process.env.INBOUND_MEDIA_BURST_MS ?? 4500) || INBOUND_BURST_WINDOW_MS,
    INBOUND_BURST_WINDOW_MS
  ),
  12000
);

const PUSH_BURST_EVENT_LUA = `
  redis.call("RPUSH", KEYS[1], ARGV[1])
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
  local prevJobId = redis.call("GET", KEYS[2])
  redis.call("SET", KEYS[2], ARGV[2], "EX", tonumber(ARGV[3]))
  return prevJobId
`;

function sanitizeJobIdPart(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function hashJobIdPart(value) {
  return crypto
    .createHash('sha256')
    .update(String(value))
    .digest('hex')
    .slice(0, 32);
}

/**
 * 10-second window hash for jobs without a database ID.
 * Prevents instant duplicate enqueues while allowing the same message/image
 * to be sent to the same user again later.
 */
function hashPayloadWithWindow(payload) {
  try {
    const timeBucket = Math.floor(Date.now() / 10000); // 10s deduplication window
    return crypto
      .createHash('sha256')
      .update(JSON.stringify({ ...payload, timeBucket }))
      .digest('hex')
      .slice(0, 16);
  } catch (e) {
    return `${Date.now()}`;
  }
}

function normalizePriority(priority) {
  const p = Number.parseInt(priority, 10);
  if (Number.isNaN(p)) return 1;
  return Math.min(Math.max(p, 1), 10);
}

function sanitizeRawEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== 'object') return null;
  const copy = { ...rawEvent };
  delete copy.access_token;
  delete copy.accessToken;
  delete copy.token;
  delete copy.signature;
  delete copy.app_secret;
  const str = JSON.stringify(copy);
  if (str.length > 5000) return { _truncated: true, _len: str.length };
  return copy;
}

/**
 * Enqueue an inbound webhook event
 */
export const enqueueInboundEvent = async ({
  platform,
  orgId,
  integrationId,
  senderId,
  customerName,
  messageText,
  imageUrl = null,
  audioUrl = null,
  audioMediaId = null,
  platformMessageId = null,
  replyToMessageId = null,
  rawEvent = null,
}) => {
  if (!platform || !orgId || !integrationId || !senderId) {
    throw new Error('[INBOUND ENQUEUE ERROR] Missing required parameters for inbound event');
  }
  if (!VALID_PLATFORMS.includes(platform)) {
    throw new Error(`[INBOUND ENQUEUE ERROR] Invalid platform: ${platform}`);
  }

 // 1. Fast Redis deduplication for Meta webhook retries (and 10s fallback if platformMessageId is absent)
  const dedupKey = platformMessageId
    ? `inbound:dedup:${sanitizeJobIdPart(orgId)}:${platform}:${hashJobIdPart(platformMessageId)}`
    : `inbound:dedup:${sanitizeJobIdPart(orgId)}:${platform}:noid:${hashPayloadWithWindow({ senderId, messageText, imageUrl, audioUrl, audioMediaId })}`;
  const dedupTtl = platformMessageId ? 3600 : 10;
  const isFirst = await redisConnection.set(dedupKey, '1', 'EX', dedupTtl, 'NX');
  if (isFirst !== 'OK') {
    console.log(`[INBOUND DEDUP] Skipping duplicate inbound event (${platformMessageId || 'noid'})`);
    return { id: dedupKey, skipped: true };
  }

  try {
    const receivedAt = new Date().toISOString();

    // 2. If burst merge is enabled (>0ms), buffer into Redis and schedule a single debounced job
    if (INBOUND_BURST_WINDOW_MS > 0) {
      const convHash = hashJobIdPart(`${orgId}:${platform}:${senderId}`);
      const burstBufferKey = `inbound:burst:${convHash}`;
      const burstLatestKey = `inbound:burst-latest:${convHash}`;
      const jobId = `inb-${sanitizeJobIdPart(orgId)}-${platform}-${convHash.slice(0, 12)}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

      const eventItem = {
        customerName,
        messageText: messageText || '',
        imageUrl: imageUrl || null,
        audioUrl: audioUrl || null,
        audioMediaId: audioMediaId || null,
        platformMessageId: platformMessageId || null,
        replyToMessageId: replyToMessageId || null,
        receivedAt,
      };

      const prevJobId = await redisConnection.eval(
        PUSH_BURST_EVENT_LUA,
        2,
        burstBufferKey,
        burstLatestKey,
        JSON.stringify(eventItem),
        jobId,
        '300'
      );

   const trimmedTxt = String(messageText || '').trim();
      const isUncaptionedMedia =
        Boolean(imageUrl || audioUrl || audioMediaId) &&
        (!trimmedTxt ||
          trimmedTxt === '[Image]' ||
          trimmedTxt === '[Customer sent an image]' ||
          trimmedTxt === '[Voice message]');
      const burstDelayMs = isUncaptionedMedia ? INBOUND_MEDIA_BURST_WINDOW_MS : INBOUND_BURST_WINDOW_MS;

      const job = await inboundQueue.add(
        `process-${platform}`,
        {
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
          replyToMessageId,
          burstBufferKey,
          burstLatestKey,
          rawEvent: sanitizeRawEvent(rawEvent),
          receivedAt,
        },
        { jobId, delay: burstDelayMs }
      );

      // Best-effort cancel superseded delayed job (safe even if already active/gone)
      if (prevJobId && prevJobId !== jobId) {
        try {
          const prevJob = await inboundQueue.getJob(prevJobId);
          if (prevJob) await prevJob.remove();
        } catch (_) {}
      }

      console.log(
        `[INBOUND BURST QUEUED] Job ID: ${job.id} | Delay: ${burstDelayMs}ms | Platform: ${platform} | Sender: ${senderId}`
      );
      return job;
    }

    // Fallback direct enqueue when INBOUND_BURST_MS=0
    let jobId;
    if (platformMessageId) {
      jobId = `in-${sanitizeJobIdPart(orgId)}-${platform}-${hashJobIdPart(platformMessageId)}`;
    } else {
      const fallback = hashPayloadWithWindow({ senderId, messageText, imageUrl });
      jobId = `in-${sanitizeJobIdPart(orgId)}-${platform}-noid-${fallback}`;
    }

    const job = await inboundQueue.add(
      `process-${platform}`,
      {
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
        replyToMessageId,
        rawEvent: sanitizeRawEvent(rawEvent),
        receivedAt,
      },
      { jobId }
    );

    console.log(`[INBOUND ENQUEUED] Job ID: ${job.id} | Platform: ${platform} | Sender: ${senderId}`);
    return job;
  } catch (err) {
    // Roll back dedup key on enqueue failure so Meta webhook retry is not blocked
    if (dedupKey) {
      await redisConnection.del(dedupKey).catch(() => {});
    }
    throw err;
  }
};

/**
 * Enqueue an outbound Meta message into BullMQ.
 * Never pass accessToken in job payload. Worker fetches from DB by orgId + integrationId.
 */
export const enqueueOutboundMessage = async ({
  platform,
  orgId,
  integrationId,
  recipientId,
  messagePayload,
  messageId = null,
  conversationId = null,
  senderType = 'bot',
  isHandoverMessage = false,
  priority = 1,
  delay = 0,
}) => {
  if (!platform || !orgId || !integrationId || !recipientId || !messagePayload) {
    throw new Error('[QUEUE ENQUEUE ERROR] Missing required parameters for outbound dispatch');
  }
  if (!VALID_PLATFORMS.includes(platform)) {
    throw new Error(`[QUEUE ENQUEUE ERROR] Invalid platform: ${platform}`);
  }

  if (senderType === 'bot' && !isHandoverMessage && !conversationId) {
    console.warn(
      `[QUEUE WARN] Bot message without conversationId, human-takeover check will be skipped. Org: ${orgId} Recipient: ${recipientId}`
    );
  }

  const safePriority = normalizePriority(priority);
  const safeDelay = typeof delay === 'number' && delay > 0 ? Math.floor(delay) : 0;

  // Idempotent Job ID: messageId থাকলে স্থায়ী আইডি, না থাকলে ১০ সেকেন্ডের উইন্ডো হ্যাশ
  let jobId;
  if (messageId) {
    const safeMsgId =
      String(messageId).length > 64 ? hashJobIdPart(messageId) : sanitizeJobIdPart(messageId);
    jobId = `out-${sanitizeJobIdPart(orgId)}-${platform}-${safeMsgId}`;
  } else {
    const fallback = hashPayloadWithWindow({ recipientId, messagePayload });
    jobId = `out-${sanitizeJobIdPart(orgId)}-${platform}-noid-${fallback}`;
  }

  const bypassHumanTakeover = senderType === 'human' || isHandoverMessage === true;

  const job = await outboundQueue.add(
    `send-${platform}`,
    {
      platform,
      orgId,
      integrationId,
      recipientId,
      messagePayload,
      messageId,
      conversationId,
      senderType,
      isHandoverMessage,
      bypassHumanTakeover,
      enqueuedAt: new Date().toISOString(),
    },
    {
      priority: safePriority,
      ...(safeDelay > 0 ? { delay: safeDelay } : {}),
      jobId,
    }
  );

  console.log(`[QUEUE ENQUEUED] Job ID: ${job.id} | Platform: ${platform} | Recipient: ${recipientId}`);
  return job;
};

/**
 * Cancel any pending abandoned-cart reminder for this conversation
 */
export const cancelAbandonedCartFollowup = async (orgId, conversationId) => {
  if (!orgId || !conversationId) return;
  const jobId = `abcart-${sanitizeJobIdPart(orgId)}-${sanitizeJobIdPart(conversationId)}`;
  try {
    const existing = await abandonedCartQueue.getJob(jobId);
    if (existing) {
      await existing.remove();
    }
  } catch (err) {
    console.warn(`[ABANDONED CART CANCEL WARN] ${jobId}: ${err.message}`);
  }
};

/**
 * Schedule (or reschedule) a single abandoned-cart follow-up reminder.
 * Clamped strictly inside Meta's 24-hour customer service window (1 min to 20 hours).
 */
export const scheduleAbandonedCartFollowup = async ({
  orgId,
  conversationId,
  platform,
  integrationId,
  senderId,
  delayMinutes = 120,
}) => {
  if (!orgId || !conversationId || !platform || !integrationId || !senderId) return null;
  if (!VALID_PLATFORMS.includes(platform)) return null;

  const safeMinutes = Math.min(Math.max(Number(delayMinutes) || 120, 1), 1200);
  const delayMs = Math.round(safeMinutes * 60 * 1000);
  const jobId = `abcart-${sanitizeJobIdPart(orgId)}-${sanitizeJobIdPart(conversationId)}`;

  // Reset timer if an older delayed job exists for this conversation
  await cancelAbandonedCartFollowup(orgId, conversationId);

  const job = await abandonedCartQueue.add(
    `abcart-${platform}`,
    {
      orgId,
      conversationId,
      platform,
      integrationId,
      senderId,
      scheduledAt: new Date().toISOString(),
    },
    {
      jobId,
      delay: delayMs,
    }
  );

  console.log(
    `[ABANDONED CART SCHEDULED] Job ${job.id} | Platform: ${platform} | Delay: ${safeMinutes}m`
  );
  return job;
};