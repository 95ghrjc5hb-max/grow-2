// saas-backend/services/queueService.js
import crypto from 'node:crypto';
import {
  getInboundQueueForOrg,
  getOutboundQueueForOrg,
  getOrgShardIndex,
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

// Both KEYS share the same {convHash} slot -> 100% Redis Cluster safe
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

function hashPayloadWithWindow(payload) {
  try {
    const timeBucket = Math.floor(Date.now() / 10000); // 10s deduplication window
    return crypto
      .createHash('sha256')
      .update(JSON.stringify({ ...payload, timeBucket }))
      .digest('hex')
      .slice(0, 16);
  } catch {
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

function detectOutboundMediaType(messagePayload) {
  if (!messagePayload || typeof messagePayload !== 'object') return 'text';
  if (messagePayload.type === 'image' || messagePayload.attachment?.type === 'image') return 'image';
  if (messagePayload.type === 'audio' || messagePayload.attachment?.type === 'audio') return 'audio';
  if (messagePayload.type === 'video' || messagePayload.attachment?.type === 'video') return 'video';
  return 'text';
}

/**
 * Enqueue an inbound webhook event onto the org's deterministic shard queue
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

  // 1. Atomic Redis deduplication (24h for platformMessageId, 10s window fallback without mid)
  const dedupKey = platformMessageId
    ? `inbound:dedup:${sanitizeJobIdPart(orgId)}:${platform}:${hashJobIdPart(platformMessageId)}`
    : `inbound:dedup:${sanitizeJobIdPart(orgId)}:${platform}:noid:${hashPayloadWithWindow({
        senderId,
        messageText,
        imageUrl,
        audioUrl,
        audioMediaId,
      })}`;
  const dedupTtl = platformMessageId ? 86400 : 10;
  const isFirst = await redisConnection.set(dedupKey, '1', 'EX', dedupTtl, 'NX');
  if (isFirst !== 'OK') {
    console.log(`[INBOUND DEDUP] Skipping duplicate inbound event (${platformMessageId || 'noid'})`);
    return { id: dedupKey, skipped: true };
  }

  const targetInboundQueue = getInboundQueueForOrg(orgId);
  const shardIndex = getOrgShardIndex(orgId);

  try {
    const receivedAt = new Date().toISOString();

    // 2. Burst coalescing path (Redis Cluster hash-tagged keys)
    if (INBOUND_BURST_WINDOW_MS > 0) {
      const convHash = hashJobIdPart(`${orgId}:${platform}:${senderId}`);
      const burstBufferKey = `inbound:burst:{${convHash}}`;
      const burstLatestKey = `inbound:burst-latest:{${convHash}}`;
      const jobId = platformMessageId
        ? `inb-${sanitizeJobIdPart(orgId)}-${platform}-${hashJobIdPart(platformMessageId)}`
        : `inb-${sanitizeJobIdPart(orgId)}-${platform}-${convHash.slice(0, 12)}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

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

      const job = await targetInboundQueue.add(
        `process-${platform}`,
        {
          platform,
          orgId,
          shardIndex,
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

      // Cancel superseded delayed job on the SAME shard queue
      if (prevJobId && prevJobId !== jobId) {
        try {
          const prevJob = await targetInboundQueue.getJob(prevJobId);
          if (prevJob) await prevJob.remove();
        } catch {}
      }

      console.log(
        `[INBOUND BURST QUEUED] Shard:${shardIndex} | Job:${job.id} | Delay:${burstDelayMs}ms | Platform:${platform}`
      );
      return job;
    }

    // 3. Direct enqueue fallback when INBOUND_BURST_MS=0 (jobId = platform_message_id hash)
    const jobId = platformMessageId
      ? `in-${sanitizeJobIdPart(orgId)}-${platform}-${hashJobIdPart(platformMessageId)}`
      : `in-${sanitizeJobIdPart(orgId)}-${platform}-noid-${hashPayloadWithWindow({
          senderId,
          messageText,
          imageUrl,
        })}`;

    const job = await targetInboundQueue.add(
      `process-${platform}`,
      {
        platform,
        orgId,
        shardIndex,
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

    console.log(`[INBOUND ENQUEUED] Shard:${shardIndex} | Job:${job.id} | Platform:${platform}`);
    return job;
  } catch (err) {
    if (dedupKey) {
      await redisConnection.del(dedupKey).catch(() => {});
    }
    throw err;
  }
};

/**
 * Enqueue an outbound Meta message onto the org's deterministic outbound shard queue.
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
  mediaType = null,
  priority = 1,
  delay = 0,
}) => {
  if (!platform || !orgId || !integrationId || !recipientId || !messagePayload) {
    throw new Error('[QUEUE ENQUEUE ERROR] Missing required parameters for outbound dispatch');
  }
  if (!VALID_PLATFORMS.includes(platform)) {
    throw new Error(`[QUEUE ENQUEUE ERROR] Invalid platform: ${platform}`);
  }

  const safePriority = normalizePriority(priority);
  const safeDelay = typeof delay === 'number' && delay > 0 ? Math.floor(delay) : 0;
  const resolvedMediaType = mediaType || detectOutboundMediaType(messagePayload);
  const targetOutboundQueue = getOutboundQueueForOrg(orgId);
  const shardIndex = getOrgShardIndex(orgId);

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

  const job = await targetOutboundQueue.add(
    resolvedMediaType === 'image' ? `send-image-${platform}` : `send-${platform}`,
    {
      platform,
      orgId,
      shardIndex,
      integrationId,
      recipientId,
      messagePayload,
      messageId,
      conversationId,
      senderType,
      mediaType: resolvedMediaType,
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

  console.log(
    `[OUTBOUND QUEUED] Shard:${shardIndex} | Job:${job.id} | Type:${resolvedMediaType} | Platform:${platform}`
  );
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
    if (existing) await existing.remove();
  } catch (err) {
    console.warn(`[ABANDONED CART CANCEL WARN] ${jobId}: ${err.message}`);
  }
};

/**
 * Schedule (or reschedule) a single abandoned-cart follow-up reminder.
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

  console.log(`[ABANDONED CART SCHEDULED] Job ${job.id} | Platform: ${platform} | Delay: ${safeMinutes}m`);
  return job;
};
