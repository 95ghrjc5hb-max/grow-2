import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import { handleCustomerMessage } from '../services/aiAgentService.js';

const DAILY_PLAYGROUND_LIMIT = Math.max(1, Number(process.env.PLAYGROUND_DAILY_LIMIT) || 50);
const DAILY_KEY_TTL_SECONDS = 90000; // 25h TTL (auto-resets every UTC day)

const INCR_WITH_TTL_LUA = `
  local current = redis.call("INCR", KEYS[1])
  if current == 1 then
    redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
  end
  return current
`;

// Fallback in-memory counter if Redis is temporarily unavailable
const fallbackDailyCounts = new Map();

async function consumeDailyPlaygroundQuota(orgId) {
  const dayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const redisKey = `playground:daily:${orgId}:${dayKey}`;

  let used = 0;
  try {
    const count = await redisConnection.eval(INCR_WITH_TTL_LUA, 1, redisKey, DAILY_KEY_TTL_SECONDS);
    used = Number(count) || 1;
  } catch (err) {
    console.warn('[PLAYGROUND QUOTA REDIS WARN] Using memory fallback:', err.message);
    const entry = fallbackDailyCounts.get(redisKey) || 0;
    used = entry + 1;
    fallbackDailyCounts.set(redisKey, used);
    if (fallbackDailyCounts.size > 500) {
      for (const k of fallbackDailyCounts.keys()) {
        if (!k.endsWith(`:${dayKey}`)) fallbackDailyCounts.delete(k);
      }
    }
  }

  const allowed = used <= DAILY_PLAYGROUND_LIMIT;
  return {
    allowed,
    limit: DAILY_PLAYGROUND_LIMIT,
    used: Math.min(used, DAILY_PLAYGROUND_LIMIT),
    remaining: Math.max(0, DAILY_PLAYGROUND_LIMIT - used),
  };
}

const DEFAULT_MOCK_VIP_PROFILE = {
  customer_name: 'VIP Test Customer',
  phone_number: '01700000000',
  delivery_address: 'House 12, Road 5, Banani, Dhaka',
  custom_details: {},
  last_order_id: 'TEST-ORD-100',
  past_order_count: 3,
};

async function resolveVerifiedOrgId(req) {
  if (req.orgId) return req.orgId;
  if (req.user?.org_id) return req.user.org_id;

  const userId = req.user?.id || req.user?.userId || null;
  if (!userId) return null;

  const { data: profile } = await supabase
    .from('profiles')
    .select('org_id')
    .eq('id', userId)
    .maybeSingle();

  if (profile?.org_id) return profile.org_id;

  const { data: member } = await supabase
    .from('organization_members')
    .select('org_id')
    .eq('user_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  return member?.org_id || null;
}

export const handlePlaygroundChat = async (req, res) => {
  try {
    // Strictly resolve tenant org_id from verified auth session (NEVER trust req.body.org_id)
    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized: Active organization workspace not found.',
      });
    }

    const {
      message = '',
      imageUrl = null,
      conversationHistory = [],
      draftOrder = {},
      sandboxOrders = [],
      simulateVip = false,
      vipProfile = null,
    } = req.body || {};

    const cleanMessage = typeof message === 'string' ? message.trim() : '';
   const cleanImageUrl = (() => {
      if (typeof imageUrl !== 'string' || !imageUrl.trim()) return null;
      try {
        const parsed = new URL(imageUrl.trim());
        if (parsed.protocol !== 'https:') return null;
        const host = parsed.hostname.toLowerCase();
        if (
          host === 'localhost' ||
          host.endsWith('.local') ||
          host.endsWith('.internal') ||
          /^(127\.|10\.|192\.168\.|169\.254\.|0\.|\[::1\]|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)
        ) {
          return null;
        }
        return parsed.toString();
      } catch {
        return null;
      }
    })();

    if (!cleanMessage && !cleanImageUrl) {
      return res.status(400).json({
        success: false,
        error: 'Message text or a valid image URL is required.',
      });
    }
  if (cleanMessage.length > 2000) {
      return res.status(400).json({
        success: false,
        error: 'Message is too long (max 2000 characters).',
      });
    }

    // Enforce strict 50 messages/day limit per workspace BEFORE any DB or LLM call
    const quota = await consumeDailyPlaygroundQuota(orgId);
    if (!quota.allowed) {
      return res.status(429).json({
        success: false,
        error: `Daily Test Playground limit reached (${quota.limit} messages/day). Please try again tomorrow.`,
        dailyLimit: quota.limit,
        dailyUsed: quota.used,
        dailyRemaining: 0,
      });
    }

// Load live store bot_configs & lightweight products (excludes heavy pgvector embedding column)
    const [{ data: botConfig }, { data: products }] = await Promise.all([
      supabase.from('bot_configs').select('*').eq('org_id', orgId).limit(1).maybeSingle(),
      supabase
        .from('products')
        .select('id, org_id, name, price, description, stock_status, image_url, shopify_product_id')
        .eq('org_id', orgId),
    ]);

    const safeHistory = Array.isArray(conversationHistory)
      ? conversationHistory.slice(-10).map((m) => ({
          role: m?.role === 'user' || m?.sender === 'customer' ? 'user' : 'assistant',
          content: String(m?.content || m?.message || '').slice(0, 1500),
          direction: m?.role === 'user' || m?.sender === 'customer' ? 'incoming' : 'outgoing',
          message: String(m?.content || m?.message || '').slice(0, 1500),
        }))
      : [];

    const safeDraft =
      draftOrder && typeof draftOrder === 'object' && !Array.isArray(draftOrder)
        ? draftOrder
        : {};

    const safeSandboxOrders = Array.isArray(sandboxOrders) ? sandboxOrders.slice(-10) : [];

    // Resolve active pending order strictly inside this sandbox session
    const lastOrderId =
      typeof (safeDraft.last_order_id || safeDraft._last_order_id) === 'string'
        ? String(safeDraft.last_order_id || safeDraft._last_order_id).trim()
        : null;

    const activePendingOrder =
      (lastOrderId
        ? safeSandboxOrders.find((o) => o?.order_id === lastOrderId && o?.status === 'pending')
        : null) ||
      [...safeSandboxOrders].reverse().find((o) => o?.status === 'pending') ||
      null;

    // Optional mock VIP profile for instant 1-Tap Checkout testing
    let mockVipProfile = null;
    if (simulateVip) {
      mockVipProfile =
        vipProfile && typeof vipProfile === 'object'
          ? {
              ...DEFAULT_MOCK_VIP_PROFILE,
              customer_name: String(vipProfile.customer_name || DEFAULT_MOCK_VIP_PROFILE.customer_name).trim(),
              phone_number: String(vipProfile.phone_number || DEFAULT_MOCK_VIP_PROFILE.phone_number).trim(),
              delivery_address: String(
                vipProfile.delivery_address || DEFAULT_MOCK_VIP_PROFILE.delivery_address
              ).trim(),
              custom_details:
                vipProfile.custom_details && typeof vipProfile.custom_details === 'object'
                  ? vipProfile.custom_details
                  : {},
            }
          : { ...DEFAULT_MOCK_VIP_PROFILE };
    }

    const aiResponse = await handleCustomerMessage({
      customerMessage: cleanMessage,
      orgId,
      conversationId: null,
      platform: 'playground',
      senderId: 'playground_tester',
      customerName: simulateVip ? mockVipProfile.customer_name : 'Playground Tester',
      storeProducts: products || [],
      conversationHistory: safeHistory,
      imageUrl: cleanImageUrl,
      draftOrder: safeDraft,
      activePendingOrder,
      repliedToMessage: null,
      botConfig: botConfig || null,
      sandboxMode: true,
      sandboxOrders: safeSandboxOrders,
      mockVipProfile,
    });

    const imagesToSend = Array.isArray(aiResponse?.imagesToSend)
      ? aiResponse.imagesToSend.filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 6)
      : [];

    return res.status(200).json({
      success: true,
      sandbox: true,
      reply:
        typeof aiResponse === 'string'
          ? aiResponse
          : aiResponse?.reply || 'Sorry, I could not process that test message.',
      imagesToSend,
      updatedState: aiResponse?.updatedState || safeDraft,
      toolTrace: Array.isArray(aiResponse?.toolTrace) ? aiResponse.toolTrace : [],
      committedOrder: aiResponse?.committedOrder || null,
      handover: Boolean(aiResponse?.handover),
      handoverReason: aiResponse?.handoverReason || null,
     currency: botConfig?.currency_symbol || '$',
      productCount: Array.isArray(products) ? products.length : 0,
      dailyLimit: quota.limit,
      dailyUsed: quota.used,
      dailyRemaining: quota.remaining,
    });
  } catch (error) {
    console.error('[PLAYGROUND CHAT ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message || 'Playground simulation failed.',
    });
  }
};