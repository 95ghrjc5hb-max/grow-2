// saas-backend/services/cacheService.js
import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_.:+-]{1,128}$/;
const SAFE_INTEGRATION_COLUMNS = 'id, org_id, platform, page_id, status, is_connected';
const NEGATIVE_SENTINEL = '__MISS__';

const WA_STATUS_BUFFER_KEY = 'wa:status:buf';
const WA_STATUS_MAX_BUFFER = 50000;

const POP_STATUS_BATCH_LUA = `
  local items = redis.call('LRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1)
  if #items > 0 then
    redis.call('LTRIM', KEYS[1], #items, -1)
  end
  return items
`;

const TTL = {
  CHANNEL_HIT: 600,      // 10 min
  CHANNEL_MISS: 30,      // 30 sec negative cache against spam floods
  BOT_CONFIG: 300,       // 5 min
  PRODUCTS: 300,         // 5 min
  INTEGRATION: 300,      // 5 min
  CONV_PAUSE: 180,       // 3 min
};

// ─── LOW-LEVEL FAIL-OPEN HELPERS ───

export async function cacheGetJson(key) {
  try {
    const raw = await redisConnection.get(key);
    if (!raw) return undefined;
    if (raw === NEGATIVE_SENTINEL) return null;
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[CACHE GET WARN] ${key}:`, err.message);
    return undefined;
  }
}

export async function cacheSetJson(key, value, ttlSec = 300) {
  try {
    const payload = value === null ? NEGATIVE_SENTINEL : JSON.stringify(value);
    await redisConnection.set(key, payload, 'EX', ttlSec);
  } catch (err) {
    console.warn(`[CACHE SET WARN] ${key}:`, err.message);
  }
}

export async function cacheDel(...keys) {
  const flat = keys.flat().filter(Boolean);
  if (flat.length === 0) return;
  try {
    await redisConnection.del(...flat);
  } catch (err) {
    console.warn('[CACHE DEL WARN]:', err.message);
  }
}

// ─── 1. WEBHOOK CHANNEL -> INTEGRATION LOOKUP (ZERO-DB HOT PATH) ───

function isIntegrationActive(integration) {
  if (!integration) return false;
  if (integration.is_connected === false) return false;
  if (integration.status === 'disconnected' || integration.status === 'needs_reauth') return false;
  return true;
}

export async function getIntegrationByChannel(platform, candidateIds = []) {
  const validIds = [
    ...new Set(
      candidateIds
        .filter(Boolean)
        .map((id) => String(id).trim())
        .filter((id) => SAFE_ID_REGEX.test(id))
    ),
  ];
  if (validIds.length === 0) return null;

  const cacheKeys = validIds.map((id) => `cache:chan:${platform}:${id}`);

  // Fast Redis MGET (1 round-trip for all candidate IDs)
  try {
    const cachedValues = await redisConnection.mget(...cacheKeys);
    let allNegative = true;

    for (const raw of cachedValues) {
      if (!raw) {
        allNegative = false;
        continue;
      }
      if (raw !== NEGATIVE_SENTINEL) {
        try {
          const parsed = JSON.parse(raw);
          if (isIntegrationActive(parsed)) return parsed;
        } catch {}
        allNegative = false;
      }
    }

    if (allNegative && cachedValues.length === cacheKeys.length) {
      return null;
    }
  } catch (err) {
    console.warn('[CACHE CHAN MGET WARN]:', err.message);
  }

  // Cache miss -> Targeted indexed Supabase lookup (zero access_token loaded)
  let matched = null;

  const { data: pageMatches } = await supabase
    .from('integrations')
    .select(SAFE_INTEGRATION_COLUMNS)
    .eq('platform', platform)
    .in('page_id', validIds)
    .limit(5);

  if (Array.isArray(pageMatches)) {
    matched = pageMatches.find(isIntegrationActive) || null;
  }

  if (!matched) {
    const jsonbFields =
      platform === 'whatsapp'
        ? ['phone_number_id', 'phoneNumberId', 'wabaId']
        : platform === 'instagram'
          ? ['ig_user_id', 'igUserId', 'instagram_id', 'instagramId', 'page_id', 'pageId']
          : ['page_id', 'pageId'];

    const orFilters = [];
    for (const id of validIds) {
      for (const field of jsonbFields) {
        orFilters.push(`credentials->>${field}.eq.${id}`);
      }
    }

    if (orFilters.length > 0) {
      const { data: jsonMatches, error: jsonErr } = await supabase
        .from('integrations')
        .select(SAFE_INTEGRATION_COLUMNS)
        .eq('platform', platform)
        .or(orFilters.join(','))
        .limit(5);

      if (!jsonErr && Array.isArray(jsonMatches)) {
        matched = jsonMatches.find(isIntegrationActive) || null;
      }
    }
  }

  // Populate Redis (pipeline single round-trip)
  try {
    const pipe = redisConnection.pipeline();
    if (matched) {
      const serialized = JSON.stringify(matched);
      for (const key of cacheKeys) {
        pipe.set(key, serialized, 'EX', TTL.CHANNEL_HIT);
      }
      if (matched.page_id) {
        pipe.set(`cache:chan:${platform}:${matched.page_id}`, serialized, 'EX', TTL.CHANNEL_HIT);
      }
    } else {
      for (const key of cacheKeys) {
        pipe.set(key, NEGATIVE_SENTINEL, 'EX', TTL.CHANNEL_MISS);
      }
    }
    await pipe.exec();
  } catch (err) {
    console.warn('[CACHE CHAN SET WARN]:', err.message);
  }

  return matched;
}

export async function invalidateChannelCache(platform, candidateIds = []) {
  const keys = candidateIds
    .filter(Boolean)
    .map((id) => `cache:chan:${platform}:${String(id).trim()}`);
  await cacheDel(keys);
}

// ─── 2. TENANT HOT DATA CACHES (ORG-SCOPED — USED IN PARTS 2, 3, 4) ───

export async function getBotConfigCached(orgId) {
  if (!orgId) return null;
  const key = `cache:bot_config:${orgId}`;
  const cached = await cacheGetJson(key);
  if (cached !== undefined) return cached;

  const { data, error } = await supabase
    .from('bot_configs')
    .select('*')
    .eq('org_id', orgId)
    .limit(1)
    .maybeSingle();

  if (error) {
    console.warn(`[CACHE BOT_CONFIG DB WARN] org=${orgId}:`, error.message);
    return null;
  }

  await cacheSetJson(key, data || null, TTL.BOT_CONFIG);
  return data || null;
}

export async function invalidateBotConfigCache(orgId) {
  if (!orgId) return;
  await cacheDel(`cache:bot_config:${orgId}`);
}

export async function getStoreProductsCached(orgId) {
  if (!orgId) return [];
  const key = `cache:products:${orgId}`;
  const cached = await cacheGetJson(key);
  if (Array.isArray(cached)) return cached;

  const { data, error } = await supabase
    .from('products')
    .select('id, org_id, name, price, description, stock_status, image_url, shopify_product_id')
    .eq('org_id', orgId);

  if (error) {
    console.warn(`[CACHE PRODUCTS DB WARN] org=${orgId}:`, error.message);
    return [];
  }

  const list = Array.isArray(data) ? data : [];
  // Guard against bloating Redis with huge catalogs (>500 products stay DB/RAG-only)
  if (list.length <= 500) {
    await cacheSetJson(key, list, TTL.PRODUCTS);
  }
  return list;
}

export async function invalidateProductsCache(orgId) {
  if (!orgId) return;
  await cacheDel(`cache:products:${orgId}`);
}

export async function getIntegrationByIdCached(orgId, integrationId) {
  if (!orgId || !integrationId) return null;
  const key = `cache:integ:${orgId}:${integrationId}`;
  const cached = await cacheGetJson(key);
  if (cached !== undefined) return cached;

  const { data, error } = await supabase
    .from('integrations')
    .select('*')
    .eq('org_id', orgId)
    .eq('id', integrationId)
    .maybeSingle();

  if (error) throw error;
  await cacheSetJson(key, data || null, TTL.INTEGRATION);
  return data || null;
}

export async function invalidateIntegrationCache(orgId, integrationId = null, platform = null, channelIds = []) {
  const keys = [];
  if (orgId && integrationId) keys.push(`cache:integ:${orgId}:${integrationId}`);
  if (platform && Array.isArray(channelIds)) {
    for (const id of channelIds.filter(Boolean)) {
      keys.push(`cache:chan:${platform}:${String(id).trim()}`);
    }
  }
  await cacheDel(keys);
}

export async function setConversationAiActiveCache(orgId, conversationId, aiActive) {
  if (!orgId || !conversationId) return;
  await cacheSetJson(`cache:conv_ai:${orgId}:${conversationId}`, Boolean(aiActive), TTL.CONV_PAUSE);
}

export async function getConversationAiActiveCached(orgId, conversationId) {
  if (!orgId || !conversationId) return true;
  const key = `cache:conv_ai:${orgId}:${conversationId}`;
  const cached = await cacheGetJson(key);
  if (typeof cached === 'boolean') return cached;

  const { data, error } = await supabase
    .from('conversations')
    .select('ai_active')
    .eq('id', conversationId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (error) return true;
  const active = data?.ai_active !== false;
  await cacheSetJson(key, active, TTL.CONV_PAUSE);
  return active;
}

// ─── 3. WHATSAPP DELIVERY/READ STATUS ASYNC BUFFER (ZERO-DB IN WEBHOOK) ───

const STATUS_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };

export async function enqueueWhatsAppStatusUpdate({ id, status, error = null }) {
  if (!id || !status) return;
  // outboundWorker already writes status='sent' immediately on Meta 200 OK
  if (status === 'sent') return;

  try {
    const pipe = redisConnection.pipeline();
    pipe.rpush(WA_STATUS_BUFFER_KEY, JSON.stringify({ id: String(id), status, error }));
    pipe.ltrim(WA_STATUS_BUFFER_KEY, -WA_STATUS_MAX_BUFFER, -1);
    await pipe.exec();
  } catch (err) {
    console.warn('[WA STATUS BUFFER WARN]:', err.message);
  }
}

export async function flushWhatsAppStatusBatch(batchSize = 50) {
  let rawItems = [];
  try {
    rawItems = await redisConnection.eval(POP_STATUS_BATCH_LUA, 1, WA_STATUS_BUFFER_KEY, String(batchSize));
  } catch (err) {
    console.warn('[WA STATUS FLUSH REDIS WARN]:', err.message);
    return 0;
  }

  if (!Array.isArray(rawItems) || rawItems.length === 0) return 0;

  // Coalesce multiple status transitions for the same message ID within the batch
  const merged = new Map();
  for (const raw of rawItems) {
    try {
      const item = JSON.parse(raw);
      if (!item?.id || !item?.status) continue;
      const prev = merged.get(item.id);
      if (!prev || (STATUS_RANK[item.status] || 0) >= (STATUS_RANK[prev.status] || 0)) {
        merged.set(item.id, item);
      }
    } catch {}
  }

  const updates = [...merged.values()];
  const CHUNK_SIZE = 10;

  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const chunk = updates.slice(i, i + CHUNK_SIZE);
    await Promise.allSettled(
      chunk.map((st) => {
        const patch = { status: st.status };
        if (st.status === 'failed' && st.error) patch.error = st.error;
        return supabase.from('messages').update(patch).eq('platform_message_id', st.id);
      })
    );
  }

  return updates.length;
}
