// saas-backend/workers/billingSyncWorker.js
import { Worker } from 'bullmq';
import { supabase } from '../config/supabase.js';
import { billingSyncQueue, redisWorkerConnection } from '../config/queue.js';
import {
  normalizeShopifyDomain,
  getValidShopifyAccessToken,
  verifyShopifySubscriptionCharge,
  getActiveShopifySubscriptions,
} from '../services/shopifyService.js';
import { sendSubscriptionEventEmail } from '../services/emailService.js';
import { logUsageEvent } from '../services/usageService.js';

const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000; // Every 6 hours
const DUE_LOOKAHEAD_MS = 5 * 60 * 1000; // 5-minute lookahead buffer
const PERIOD_ADVANCE_TOLERANCE_MS = 60 * 1000; // 1-minute clock tolerance

const SHOPIFY_PLAN_CATALOG = {
  pro: { name: 'Grow Pro', price: 15, limit: 2000 },
  premium: { name: 'Grow Premium', price: 30, limit: 5000 },
  unlimited: { name: 'Grow Unlimited', price: 60, limit: 10000 },
};

function resolveShopifyPlanFromName(rawPlanName) {
  const normalized = String(rawPlanName || '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('unlimited') || normalized === '60') return SHOPIFY_PLAN_CATALOG.unlimited;
  if (normalized.includes('premium') || normalized === '30') return SHOPIFY_PLAN_CATALOG.premium;
  if (normalized.includes('pro') || normalized === '15') return SHOPIFY_PLAN_CATALOG.pro;
  return null;
}

function isSubscriptionEligible(sub, allowTestCharges) {
  if (!sub || sub.status !== 'ACTIVE') return false;
  if (sub.test && !allowTestCharges) return false;
  return true;
}

async function syncSingleShopifyAccount(acc, allowTestCharges) {
  const orgId = acc.org_id || acc.workspace_id;
  const storedChargeId = String(acc.shopify_charge_id || '').trim();
  const storedStatus = String(acc.shopify_status || '').trim().toLowerCase();

  if (!orgId || !storedChargeId) return 'skipped';

  const { data: integration } = await supabase
    .from('integrations')
    .select('id, org_id, status, is_connected, access_token, page_id, credentials')
    .eq('platform', 'shopify')
    .eq('org_id', orgId)
    .maybeSingle();

  if (!integration || integration.is_connected === false || integration.status === 'disconnected') {
    return 'disconnected';
  }

  const shopDomain = normalizeShopifyDomain(integration.page_id);
  if (!shopDomain || (!integration.access_token && !integration.credentials?.access_token)) {
    return 'missing_credentials';
  }

  const validToken = await getValidShopifyAccessToken(integration);
  const nowIso = new Date().toISOString();

  // 1. Verify stored subscription charge directly against Shopify GraphQL
  const verifiedSub = await verifyShopifySubscriptionCharge(shopDomain, validToken, storedChargeId);

  let activeSub = isSubscriptionEligible(verifiedSub, allowTestCharges) ? verifiedSub : null;

  // 2. If stored charge is no longer ACTIVE, check whether the store switched to a newer ACTIVE charge
  if (!activeSub) {
    const activeSubs = await getActiveShopifySubscriptions(shopDomain, validToken);
    activeSub = activeSubs.find((s) => isSubscriptionEligible(s, allowTestCharges)) || null;
  }

  // Case A: Store has a valid ACTIVE Shopify subscription
  if (activeSub) {
    const activeChargeId = activeSub.numericId || storedChargeId;
    const isNewCharge = activeChargeId !== storedChargeId;
    const liveRenewsAt = activeSub.currentPeriodEnd || null;
    const storedMs = acc.shopify_renews_at ? Date.parse(acc.shopify_renews_at) : NaN;
    const liveMs = liveRenewsAt ? Date.parse(liveRenewsAt) : NaN;

    const needsBackfill = !Number.isFinite(storedMs) && Number.isFinite(liveMs);
    const isPeriodAdvanced =
      Number.isFinite(storedMs) &&
      Number.isFinite(liveMs) &&
      liveMs > storedMs + PERIOD_ADVANCE_TOLERANCE_MS;
    const isUnfrozen = storedStatus === 'past_due';

    const matchedPlan = resolveShopifyPlanFromName(activeSub.name);
    const planValid = matchedPlan && activeSub.amount >= matchedPlan.price;

    if (isNewCharge || isPeriodAdvanced) {
      const nextPlanName = planValid ? matchedPlan.name : acc.shopify_plan || 'Grow Pro';
      const nextLimit = planValid ? matchedPlan.limit : Number(acc.shopify_messages_limit) || 2000;

      const { error: updateErr } = await supabase
        .from('billing_accounts')
        .update({
          shopify_plan: nextPlanName,
          shopify_status: 'active',
          shopify_charge_id: activeChargeId,
          shopify_messages_limit: nextLimit,
          shopify_messages_used: 0,
          shopify_renews_at: liveRenewsAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          shopify_cycle_start: nowIso,
          shopify_alert_80_sent_at: null,
          shopify_alert_100_sent_at: null,
          updated_at: nowIso,
        })
        .eq('id', acc.id);

      if (updateErr) throw updateErr;

      logUsageEvent({
        orgId,
        channel: 'shopify',
        eventType: isNewCharge ? 'shopify_plan_synced' : 'shopify_cycle_reset',
        creditsDelta: 0,
        metadata: {
          plan: nextPlanName,
          limit: nextLimit,
          charge_id: activeChargeId,
          renews_at: liveRenewsAt,
        },
      });

      sendSubscriptionEventEmail({
        orgId,
        eventType: isNewCharge ? 'activated' : 'renewed',
        product: 'shopify',
        plan: nextPlanName,
        limit: nextLimit,
        renewsAt: liveRenewsAt,
      }).catch((err) => console.warn('[BILLING SYNC EMAIL WARN]:', err.message));

      console.log(
        `[BILLING SYNC] Reset Shopify quota for org ${orgId} (${nextPlanName}, next renewal: ${liveRenewsAt})`
      );
      return 'reset';
    }

    if (needsBackfill || isUnfrozen) {
      const { error: updateErr } = await supabase
        .from('billing_accounts')
        .update({
          shopify_status: 'active',
          ...(liveRenewsAt ? { shopify_renews_at: liveRenewsAt } : {}),
          ...(!acc.shopify_cycle_start ? { shopify_cycle_start: activeSub.createdAt || nowIso } : {}),
          updated_at: nowIso,
        })
        .eq('id', acc.id);

      if (updateErr) throw updateErr;

      console.log(
        `[BILLING SYNC] Backfilled/synced active Shopify renewal for org ${orgId} (${liveRenewsAt})`
      );
      return 'backfilled';
    }

    return 'unchanged';
  }

  // Case B: Stored subscription is FROZEN (payment issue)
  const verifiedStatus = String(verifiedSub?.status || '').toUpperCase();
  if (verifiedStatus === 'FROZEN') {
    const { error: updateErr } = await supabase
      .from('billing_accounts')
      .update({
        shopify_status: 'past_due',
        updated_at: nowIso,
      })
      .eq('id', acc.id);

    if (updateErr) throw updateErr;

    if (storedStatus === 'active') {
      sendSubscriptionEventEmail({
        orgId,
        eventType: 'payment_failed',
        product: 'shopify',
        plan: acc.shopify_plan || 'Grow Pro',
        limit: acc.shopify_messages_limit || null,
      }).catch((err) => console.warn('[BILLING SYNC EMAIL WARN]:', err.message));
    }

    console.log(`[BILLING SYNC] Marked org ${orgId} Shopify subscription as past_due (FROZEN)`);
    return 'frozen';
  }

  // Case C: Stored subscription is CANCELLED / EXPIRED / DECLINED and no active replacement exists
  if (['CANCELLED', 'EXPIRED', 'DECLINED'].includes(verifiedStatus)) {
    const nextStatus = verifiedStatus === 'EXPIRED' ? 'expired' : 'canceled';
    const { error: updateErr } = await supabase
      .from('billing_accounts')
      .update({
        shopify_status: nextStatus,
        shopify_renews_at: null,
        updated_at: nowIso,
      })
      .eq('id', acc.id);

    if (updateErr) throw updateErr;

    if (['active', 'past_due'].includes(storedStatus)) {
      sendSubscriptionEventEmail({
        orgId,
        eventType: 'canceled',
        product: 'shopify',
        plan: acc.shopify_plan || 'Grow Pro',
        limit: acc.shopify_messages_limit || null,
      }).catch((err) => console.warn('[BILLING SYNC EMAIL WARN]:', err.message));
    }

    console.log(`[BILLING SYNC] Marked org ${orgId} Shopify subscription as ${nextStatus}`);
    return 'ended';
  }

  return 'unchanged';
}

export const billingSyncWorker = new Worker(
  'billing-sync',
  async (job) => {
    const allowTestCharges = process.env.SHOPIFY_BILLING_TEST_MODE === 'true';

    // Only load paid Shopify subscriptions (one-time Free trials have shopify_charge_id = NULL and never reset)
    const { data: accounts, error } = await supabase
      .from('billing_accounts')
      .select(
        'id, org_id, workspace_id, shopify_plan, shopify_status, shopify_charge_id, shopify_messages_limit, shopify_messages_used, shopify_renews_at, shopify_cycle_start'
      )
      .not('shopify_charge_id', 'is', null)
      .neq('shopify_charge_id', '')
      .in('shopify_status', ['active', 'past_due']);

    if (error) {
      throw new Error(`Failed to fetch Shopify billing accounts: ${error.message}`);
    }

    const nowMs = Date.now();
    const dueAccounts = (accounts || []).filter((acc) => {
      const status = String(acc.shopify_status || '').toLowerCase();
      if (status === 'past_due') return true;
      if (!acc.shopify_renews_at) return true; // Backfill existing paid stores missing renewal date
      const renewsMs = Date.parse(acc.shopify_renews_at);
      return !Number.isFinite(renewsMs) || renewsMs <= nowMs + DUE_LOOKAHEAD_MS;
    });

    const summary = {
      trigger: job.data?.trigger || 'unknown',
      totalPaid: accounts?.length || 0,
      checked: dueAccounts.length,
      reset: 0,
      backfilled: 0,
      frozen: 0,
      ended: 0,
      errors: 0,
    };

    for (const acc of dueAccounts) {
      try {
        const outcome = await syncSingleShopifyAccount(acc, allowTestCharges);
        if (outcome in summary) summary[outcome] += 1;
      } catch (err) {
        summary.errors += 1;
        console.warn(
          `[BILLING SYNC WARN] Org ${acc.org_id || acc.workspace_id} charge ${acc.shopify_charge_id}:`,
          err.message
        );
      }
    }

    console.log('[BILLING SYNC COMPLETE]', JSON.stringify(summary));
    return summary;
  },
  {
    connection: redisWorkerConnection,
    concurrency: 1,
    lockDuration: 120000,
    stalledInterval: 30000,
    maxStalledCount: 1,
  }
);

billingSyncWorker.on('failed', (job, err) => {
  console.error(`[BILLING SYNC WORKER FAILED] Job ${job?.id}:`, err.message);
});

billingSyncWorker.on('error', (err) => {
  console.error(`[BILLING SYNC WORKER ERROR]:`, err.message);
});

/**
 * Registers the idempotent 6-hour recurring Shopify billing sync schedule
 * plus a single startup check (15s after boot) to backfill existing paid stores.
 */
export const scheduleBillingSyncJob = async () => {
  try {
    if (typeof billingSyncQueue.upsertJobScheduler === 'function') {
      await billingSyncQueue.upsertJobScheduler(
        'shopify-billing-sync-6h',
        { every: SYNC_INTERVAL_MS },
        {
          name: 'sync-shopify-billing',
          data: { trigger: 'scheduled_6h' },
        }
      );
    } else {
      await billingSyncQueue.add(
        'sync-shopify-billing',
        { trigger: 'scheduled_6h' },
        {
          repeat: { every: SYNC_INTERVAL_MS },
          jobId: 'shopify-billing-sync-6h',
        }
      );
    }

    // One-time startup sweep (deduped per hour so rapid restarts don't spam Shopify API)
    const hourBucket = Math.floor(Date.now() / (60 * 60 * 1000));
    await billingSyncQueue.add(
      'sync-shopify-billing',
      { trigger: 'startup_backfill' },
      {
        jobId: `shopify-billing-sync-boot-${hourBucket}`,
        delay: 15000,
      }
    );

    console.log('📅 [BILLING SYNC] Shopify 6-hour billing & quota reset scheduler active.');
  } catch (err) {
    console.error('[BILLING SYNC SCHEDULE ERROR]:', err.message);
  }
};

export default billingSyncWorker;
