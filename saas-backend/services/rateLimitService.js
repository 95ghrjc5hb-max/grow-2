// saas-backend/services/rateLimitService.js
import { redisConnection } from '../config/queue.js';

// All keys share {orgId} hash tag -> 100% safe on both single Redis and Redis Cluster
const SINGLE_WINDOW_LIMIT_LUA = `
  local current = tonumber(redis.call('GET', KEYS[1]) or '0')
  local limit = tonumber(ARGV[1])
  local windowMs = tonumber(ARGV[2])
  if current >= limit then
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl < 50 then ttl = windowMs end
    return {0, ttl}
  end
  local nextVal = redis.call('INCR', KEYS[1])
  if nextVal == 1 or redis.call('PTTL', KEYS[1]) < 0 then
    redis.call('PEXPIRE', KEYS[1], windowMs)
  end
  return {1, 0}
`;

// Atomic 3-tier outbound check (cooldown + org + channel + customer) in ONE Redis round-trip
const OUTBOUND_THREE_TIER_LUA = `
  local coolTtl = redis.call('PTTL', KEYS[4])
  if coolTtl > 0 then
    return {0, 'cooldown', coolTtl}
  end

  local orgCount = tonumber(redis.call('GET', KEYS[1]) or '0')
  if orgCount >= tonumber(ARGV[1]) then
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl < 50 then ttl = tonumber(ARGV[2]) end
    return {0, 'org', ttl}
  end

  local chanCount = tonumber(redis.call('GET', KEYS[2]) or '0')
  if chanCount >= tonumber(ARGV[3]) then
    local ttl = redis.call('PTTL', KEYS[2])
    if ttl < 50 then ttl = tonumber(ARGV[4]) end
    return {0, 'channel', ttl}
  end

  local custCount = tonumber(redis.call('GET', KEYS[3]) or '0')
  if custCount >= tonumber(ARGV[5]) then
    local ttl = redis.call('PTTL', KEYS[3])
    if ttl < 50 then ttl = tonumber(ARGV[6]) end
    return {0, 'customer', ttl}
  end

  local n1 = redis.call('INCR', KEYS[1])
  if n1 == 1 or redis.call('PTTL', KEYS[1]) < 0 then
    redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
  end

  local n2 = redis.call('INCR', KEYS[2])
  if n2 == 1 or redis.call('PTTL', KEYS[2]) < 0 then
    redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[4]))
  end

  local n3 = redis.call('INCR', KEYS[3])
  if n3 == 1 or redis.call('PTTL', KEYS[3]) < 0 then
    redis.call('PEXPIRE', KEYS[3], tonumber(ARGV[6]))
  end

  return {1, 'ok', 0}
`;

const INBOUND_ORG_LIMIT_PER_SEC = Math.max(
  Number.parseInt(process.env.INBOUND_ORG_RATE_LIMIT_PER_SEC || '25', 10) || 25,
  1
);

const OUTBOUND_ORG_LIMIT_PER_SEC = Math.max(
  Number.parseInt(process.env.OUTBOUND_ORG_RATE_LIMIT_PER_SEC || '60', 10) || 60,
  1
);

const OUTBOUND_WHATSAPP_CHANNEL_LIMIT_PER_SEC = Math.max(
  Number.parseInt(process.env.OUTBOUND_WA_CHANNEL_LIMIT_PER_SEC || '40', 10) || 40,
  1
);

const OUTBOUND_META_CHANNEL_LIMIT_PER_SEC = Math.max(
  Number.parseInt(process.env.OUTBOUND_META_CHANNEL_LIMIT_PER_SEC || '20', 10) || 20,
  1
);

// Allows text + up to 3 staggered images smoothly while preventing per-customer spam bursts
const OUTBOUND_CUSTOMER_LIMIT_PER_2SEC = Math.max(
  Number.parseInt(process.env.OUTBOUND_CUSTOMER_LIMIT_PER_2SEC || '4', 10) || 4,
  1
);

/**
 * Parses optional WORKER_SHARDS env (e.g. "0-15" or "0,1,2,3") so large deployments
 * can pin worker replicas to shard ranges without changing code.
 */
export function getAssignedShardIndices(totalShards = 1) {
  const safeTotal = Math.max(Number(totalShards) || 1, 1);
  if (safeTotal === 1) return [0];

  const raw = String(process.env.WORKER_SHARDS || '').trim();
  if (!raw) {
    return Array.from({ length: safeTotal }, (_, i) => i);
  }

  const set = new Set();
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(0, Number.parseInt(rangeMatch[1], 10));
      const end = Math.min(safeTotal - 1, Number.parseInt(rangeMatch[2], 10));
      for (let i = start; i <= end; i++) set.add(i);
    } else if (/^\d+$/.test(token)) {
      const idx = Number.parseInt(token, 10);
      if (idx >= 0 && idx < safeTotal) set.add(idx);
    }
  }

  return set.size > 0
    ? [...set].sort((a, b) => a - b)
    : Array.from({ length: safeTotal }, (_, i) => i);
}

/**
 * Inbound per-org fairness gate (noisy-neighbor protection without dropping webhooks)
 */
export async function checkInboundOrgFairness(orgId) {
  if (!orgId) return { allowed: true, retryAfterMs: 0 };
  const key = `rl:in:{${orgId}}:org`;
  try {
    const res = await redisConnection.eval(
      SINGLE_WINDOW_LIMIT_LUA,
      1,
      key,
      String(INBOUND_ORG_LIMIT_PER_SEC),
      '1000'
    );
    const allowed = Number(res?.[0]) === 1;
    const ttl = Number(res?.[1]) || 500;
    return {
      allowed,
      retryAfterMs: allowed ? 0 : Math.min(Math.max(ttl, 250), 3000),
    };
  } catch (err) {
    console.warn('[RATE LIMIT INBOUND WARN] Fail-open:', err.message);
    return { allowed: true, retryAfterMs: 0 };
  }
}

/**
 * Outbound 3-tier rate limiter: Per-Org, Per-Channel (Integration), and Per-Customer
 */
export async function checkOutboundRateLimit({
  orgId,
  platform,
  integrationId,
  recipientId,
  mediaType = 'text',
}) {
  if (!orgId || !integrationId || !recipientId) {
    return { allowed: true, scope: 'ok', retryAfterMs: 0 };
  }

  const orgKey = `rl:out:{${orgId}}:org`;
  const chanKey = `rl:out:{${orgId}}:chan:${platform}:${integrationId}`;
  const custKey = `rl:out:{${orgId}}:cust:${platform}:${recipientId}`;
  const coolKey = `rl:out:{${orgId}}:cool:${platform}:${integrationId}`;

  const channelLimit =
    platform === 'whatsapp'
      ? OUTBOUND_WHATSAPP_CHANNEL_LIMIT_PER_SEC
      : OUTBOUND_META_CHANNEL_LIMIT_PER_SEC;

  // Separate image jobs use slightly gentler per-customer pacing to keep Meta gallery order clean
  const customerWindowMs = mediaType === 'image' ? 2500 : 2000;

  try {
    const res = await redisConnection.eval(
      OUTBOUND_THREE_TIER_LUA,
      4,
      orgKey,
      chanKey,
      custKey,
      coolKey,
      String(OUTBOUND_ORG_LIMIT_PER_SEC),
      '1000',
      String(channelLimit),
      '1000',
      String(OUTBOUND_CUSTOMER_LIMIT_PER_2SEC),
      String(customerWindowMs)
    );

    const allowed = Number(res?.[0]) === 1;
    const scope = String(res?.[1] || 'ok');
    const ttl = Number(res?.[2]) || 500;

    return {
      allowed,
      scope,
      retryAfterMs: allowed ? 0 : Math.min(Math.max(ttl, 250), 15000),
    };
  } catch (err) {
    console.warn('[RATE LIMIT OUTBOUND WARN] Fail-open:', err.message);
    return { allowed: true, scope: 'ok', retryAfterMs: 0 };
  }
}

/**
 * Sets a short channel-level cooldown when Meta explicitly responds with 429 / throttle error
 */
export async function setOutboundChannelCooldown({
  orgId,
  platform,
  integrationId,
  cooldownMs = 5000,
}) {
  if (!orgId || !platform || !integrationId) return;
  const safeMs = Math.min(Math.max(Number(cooldownMs) || 5000, 1000), 60000);
  const coolKey = `rl:out:{${orgId}}:cool:${platform}:${integrationId}`;
  try {
    await redisConnection.set(coolKey, '1', 'PX', safeMs);
  } catch (err) {
    console.warn('[OUTBOUND COOLDOWN WARN]:', err.message);
  }
}

const INBOUND_SENDER_LIMIT_PER_MIN = Math.max(
  Number.parseInt(process.env.INBOUND_SENDER_RPM || '15', 10) || 15,
  3
);

const SHOPIFY_ORG_CHAT_RPM = Math.max(
  Number.parseInt(process.env.SHOPIFY_SHOP_CHAT_RPM || '120', 10) || 120,
  20
);

/**
 * Per-customer inbound anti-spam guard (limits single-sender LLM token burn)
 */
export async function checkInboundSenderRateLimit(orgId, platform, senderId) {
  if (!orgId || !platform || !senderId) return { allowed: true };
  const key = `rl:in:{${orgId}}:sender:${platform}:${senderId}`;
  try {
    const res = await redisConnection.eval(
      SINGLE_WINDOW_LIMIT_LUA,
      1,
      key,
      String(INBOUND_SENDER_LIMIT_PER_MIN),
      '60000'
    );
    return { allowed: Number(res?.[0]) === 1 };
  } catch (err) {
    console.warn('[RATE LIMIT SENDER WARN] Fail-open:', err.message);
    return { allowed: true };
  }
}

/**
 * Cooldown (10 min per conversation) to avoid Slack/Discord handover alert floods
 */
export async function shouldSendHandoverAlert(orgId, conversationId, cooldownSec = 600) {
  if (!orgId || !conversationId) return true;
  const key = `alert:cool:{${orgId}}:handover:${conversationId}`;
  try {
    const ok = await redisConnection.set(key, '1', 'EX', cooldownSec, 'NX');
    return ok === 'OK';
  } catch {
    return true;
  }
}

/**
 * Verified per-org Shopify storefront chat limiter (atomic Lua, immune to fake shop names)
 */
export async function checkShopifyOrgChatRateLimit(orgId) {
  if (!orgId) return { allowed: true };
  const key = `rl:shopify:org:{${orgId}}`;
  try {
    const res = await redisConnection.eval(
      SINGLE_WINDOW_LIMIT_LUA,
      1,
      key,
      String(SHOPIFY_ORG_CHAT_RPM),
      '60000'
    );
    return { allowed: Number(res?.[0]) === 1 };
  } catch (err) {
    console.warn('[SHOPIFY ORG RATE LIMIT WARN] Fail-open:', err.message);
    return { allowed: true };
  }
}

