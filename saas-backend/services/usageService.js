// saas-backend/services/usageService.js
import { supabase } from '../config/supabase.js';
import { sendQuotaAlertEmail } from './emailService.js';

const DB_TIMEOUT_MS = 8000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Helper: Enforces a strict timeout on Supabase queries so a hanging DB connection
 * fails closed instead of hanging the worker indefinitely.
 */
const withTimeout = async (promise, label = 'supabase_query') => {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`TIMEOUT: ${label} exceeded ${DB_TIMEOUT_MS}ms`));
    }, DB_TIMEOUT_MS);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
};

function normalizeUuid(value) {
  const clean = String(value || '').trim();
  return UUID_REGEX.test(clean) ? clean : null;
}

/**
 * Fire-and-forget lightweight audit logger into public.usage_events.
 * Never blocks or throws on the main messaging path.
 */
export const logUsageEvent = ({
  orgId,
  channel = 'unknown',
  eventType = 'message',
  creditsDelta = 0,
  metadata = {},
}) => {
  const cleanOrgId = normalizeUuid(orgId);
  if (!cleanOrgId) return;

  supabase
    .from('usage_events')
    .insert({
      org_id: cleanOrgId,
      channel: String(channel || 'unknown').toLowerCase(),
      event_type: String(eventType || 'message'),
      credits_delta: Number(creditsDelta) || 0,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
    })
    .then(({ error }) => {
      if (error) {
        console.warn('[USAGE AUDIT LOG WARN]:', error.message);
      }
    })
    .catch((err) => {
      console.warn('[USAGE AUDIT LOG WARN]:', err.message);
    });
};

function dispatchQuotaAlertIfTriggered(orgId, product, rpcResult) {
  const threshold = rpcResult?.trigger_alert;
  if (threshold !== '80' && threshold !== '100') return;

  sendQuotaAlertEmail({
    orgId,
    product,
    threshold,
    used: Number(rpcResult.used ?? 0),
    limit: Number(rpcResult.limit ?? 0),
    plan: rpcResult.plan || 'Grow Free',
  }).catch((err) => {
    console.warn('[QUOTA ALERT EMAIL WARN]:', err.message);
  });
}

function formatQuotaResult(data, fallbackConvId = null) {
  return {
    allowed: Boolean(data?.allowed),
    reason: data?.reason || null,
    used: Number(data?.used ?? 0),
    limit: Number(data?.limit ?? 0),
    percentUsed: Number(data?.percent_used ?? 0),
    plan: data?.plan || 'Grow Free',
    chargedCredit: Boolean(data?.charged_credit),
    messageCount: data?.message_count ?? null,
    conversationId: data?.conversation_id || fallbackConvId || null,
    triggerAlert: data?.trigger_alert || null,
  };
}

/**
 * 1. Shopify Storefront Usage Tracking (1 message = 1 count)
 * Single Postgres Atomic RPC (0% concurrency conflict) + Fail-Closed + 80%/100% Email Alerts
 */
export const checkAndIncrementShopifyUsage = async (orgId, { conversationId = null } = {}) => {
  const cleanOrgId = normalizeUuid(orgId);
  if (!cleanOrgId) {
    return { allowed: false, reason: 'invalid_org', chargedCredit: false };
  }

  try {
    const { data, error } = await withTimeout(
      supabase.rpc('consume_shopify_message_quota', { p_org_id: cleanOrgId }),
      'rpc_consume_shopify_quota'
    );

    if (error || !data || typeof data !== 'object') {
      console.error('[SHOPIFY USAGE BLOCKED]: RPC failed:', error?.message || 'empty_response');
      return { allowed: false, reason: 'db_error', chargedCredit: false };
    }

    dispatchQuotaAlertIfTriggered(cleanOrgId, 'shopify', data);

    const result = formatQuotaResult(data, normalizeUuid(conversationId));

    if (result.allowed) {
      logUsageEvent({
        orgId: cleanOrgId,
        channel: 'shopify',
        eventType: 'shopify_message_charged',
        creditsDelta: 1,
        metadata: {
          plan: result.plan,
          used: result.used,
          limit: result.limit,
          conversation_id: result.conversationId,
        },
      });
    } else {
      console.warn(
        `[SHOPIFY USAGE BLOCKED]: Org ${cleanOrgId} reason=${result.reason} (${result.used}/${result.limit})`
      );
      logUsageEvent({
        orgId: cleanOrgId,
        channel: 'shopify',
        eventType: `blocked_${result.reason || 'unknown'}`,
        creditsDelta: 0,
        metadata: { plan: result.plan, used: result.used, limit: result.limit },
      });
    }

    return result;
  } catch (err) {
    console.error('[SHOPIFY USAGE CRITICAL ERROR]:', err.message);
    return { allowed: false, reason: 'server_error', chargedCredit: false };
  }
};

/**
 * Refund 1 Shopify message credit when AI fails after quota deduction.
 */
export const refundShopifyUsage = async (orgId, { reason = 'ai_error', conversationId = null } = {}) => {
  const cleanOrgId = normalizeUuid(orgId);
  if (!cleanOrgId) return { refunded: false };

  try {
    const { data, error } = await withTimeout(
      supabase.rpc('refund_shopify_message_quota', { p_org_id: cleanOrgId }),
      'rpc_refund_shopify_quota'
    );

    if (error) {
      console.error('[SHOPIFY USAGE REFUND ERROR]:', error.message);
      return { refunded: false };
    }

    if (data?.refunded) {
      logUsageEvent({
        orgId: cleanOrgId,
        channel: 'shopify',
        eventType: 'shopify_message_refunded',
        creditsDelta: -1,
        metadata: { reason, conversation_id: normalizeUuid(conversationId) },
      });
    }

    return { refunded: Boolean(data?.refunded), used: data?.used ?? null };
  } catch (err) {
    console.error('[SHOPIFY USAGE REFUND CRITICAL ERROR]:', err.message);
    return { refunded: false };
  }
};

/**
 * 2. Meta Channels Usage Tracking (Messenger, IG, WhatsApp)
 * Charges 1 customer credit per 20 messages per conversation (Msg 1, 21, 41, 61...)
 * Single Postgres Atomic RPC (0% concurrency conflict) + Expiry Guard + 80%/100% Email Alerts
 */
export const checkAndIncrementMetaUsage = async (
  orgId,
  customerIdentifier,
  { conversationId = null, channel = null } = {}
) => {
  const cleanOrgId = normalizeUuid(orgId);
  const cleanConvId = normalizeUuid(conversationId);
  const cleanCustomerId = customerIdentifier ? String(customerIdentifier).trim() : null;
  const cleanChannel = channel ? String(channel).trim().toLowerCase() : null;

  if (!cleanOrgId || (!cleanConvId && !cleanCustomerId)) {
    console.error('[USAGE ERROR]: Missing valid orgId or conversation/customer identifier');
    return { allowed: false, reason: 'invalid_parameters', chargedCredit: false };
  }

  try {
    const { data, error } = await withTimeout(
      supabase.rpc('consume_meta_message_quota', {
        p_org_id: cleanOrgId,
        p_conversation_id: cleanConvId,
        p_customer_identifier: cleanCustomerId,
        p_channel: cleanChannel,
      }),
      'rpc_consume_meta_quota'
    );

    if (error || !data || typeof data !== 'object') {
      console.error('[USAGE ERROR]: Meta quota RPC failed:', error?.message || 'empty_response');
      return { allowed: false, reason: 'db_error', chargedCredit: false };
    }

    dispatchQuotaAlertIfTriggered(cleanOrgId, 'meta', data);

    const result = formatQuotaResult(data, cleanConvId);

    if (result.allowed) {
      if (result.chargedCredit) {
        console.log(
          `[USAGE INCREMENT SUCCESS]: Org ${cleanOrgId} meta_customers_used: ${result.used}/${result.limit} (${result.percentUsed}%)`
        );
      }
      logUsageEvent({
        orgId: cleanOrgId,
        channel: cleanChannel || 'meta',
        eventType: result.chargedCredit ? 'meta_credit_charged' : 'meta_message_in_block',
        creditsDelta: result.chargedCredit ? 1 : 0,
        metadata: {
          plan: result.plan,
          used: result.used,
          limit: result.limit,
          message_count: result.messageCount,
          conversation_id: result.conversationId,
        },
      });
    } else {
      console.warn(
        `[AI BLOCKED]: Org ${cleanOrgId} reason=${result.reason} (${result.used}/${result.limit})`
      );
      logUsageEvent({
        orgId: cleanOrgId,
        channel: cleanChannel || 'meta',
        eventType: `blocked_${result.reason || 'unknown'}`,
        creditsDelta: 0,
        metadata: {
          plan: result.plan,
          used: result.used,
          limit: result.limit,
          conversation_id: result.conversationId,
        },
      });
    }

    return result;
  } catch (err) {
    console.error('[USAGE SERVICE CRITICAL ERROR]:', err.message);
    return { allowed: false, reason: 'server_error', chargedCredit: false };
  }
};

/**
 * Refund Meta message count (and 1 customer credit if charged this turn) when AI crashes.
 */
export const refundMetaUsage = async (
  orgId,
  { conversationId = null, chargedCredit = false, channel = 'meta', reason = 'ai_error' } = {}
) => {
  const cleanOrgId = normalizeUuid(orgId);
  const cleanConvId = normalizeUuid(conversationId);
  if (!cleanOrgId || (!cleanConvId && !chargedCredit)) {
    return { refunded: false };
  }

  try {
    const { data, error } = await withTimeout(
      supabase.rpc('refund_meta_message_quota', {
        p_org_id: cleanOrgId,
        p_conversation_id: cleanConvId,
        p_refund_credit: Boolean(chargedCredit),
      }),
      'rpc_refund_meta_quota'
    );

    if (error) {
      console.error('[META USAGE REFUND ERROR]:', error.message);
      return { refunded: false };
    }

    if (data?.refunded) {
      logUsageEvent({
        orgId: cleanOrgId,
        channel: channel || 'meta',
        eventType: 'meta_usage_refunded',
        creditsDelta: chargedCredit ? -1 : 0,
        metadata: { reason, conversation_id: cleanConvId, credit_refunded: Boolean(chargedCredit) },
      });
    }

    return { refunded: Boolean(data?.refunded), creditRefunded: Boolean(data?.credit_refunded) };
  } catch (err) {
    console.error('[META USAGE REFUND CRITICAL ERROR]:', err.message);
    return { refunded: false };
  }
};
