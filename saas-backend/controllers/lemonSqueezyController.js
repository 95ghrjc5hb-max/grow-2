import crypto from 'node:crypto';
import { createLemonSqueezyCheckout } from '../services/lemonSqueezyService.js';
import { sendSubscriptionEventEmail } from '../services/emailService.js';
import { supabase } from '../config/supabase.js';


const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function verifyLemonSqueezySignature(req) {
    const secret = process.env.LEMON_SQUEEZY_WEBHOOK_SECRET;
    const signature = req.headers['x-signature'];

    if (!secret || !signature || typeof signature !== 'string') {
        return false;
    }

    const rawPayload = req.rawBody
        ? Buffer.from(req.rawBody)
        : Buffer.from(JSON.stringify(req.body || {}), 'utf8');

    const digest = crypto
        .createHmac('sha256', secret)
        .update(rawPayload)
        .digest('hex');

    const sigBuf = Buffer.from(signature.trim(), 'utf8');
    const digestBuf = Buffer.from(digest, 'utf8');

    if (sigBuf.length !== digestBuf.length) {
        return false;
    }

    return crypto.timingSafeEqual(sigBuf, digestBuf);
}

export const createCheckoutSession = async (req, res) => {
    try {
        const { plan, planName } = req.body;
        const requestedPlan = plan || planName;

        // SECURITY FIX: Never trust req.body.workspaceId or raw headers.
        // authenticateToken already validates x-workspace-id against organization_members.
        let activeWorkspaceId = req.orgId || req.user?.org_id || null;

        if (!activeWorkspaceId && req.user?.id) {
            const { data: member } = await supabase
                .from('organization_members')
                .select('org_id')
                .eq('user_id', req.user.id)
                .order('created_at', { ascending: true })
                .limit(1)
                .maybeSingle();
            activeWorkspaceId = member?.org_id || null;
        }

        if (!activeWorkspaceId) {
            return res.status(401).json({
                success: false,
                error: 'Unauthorized: Valid workspace not found.'
            });
        }

        const userEmail = req.user?.email;
        if (!userEmail) {
            return res.status(401).json({
                success: false,
                error: 'Unauthorized: Verified user email is required.'
            });
        }

        if (!requestedPlan) {
            return res.status(400).json({
                success: false,
                error: 'Plan name is required.'
            });
        }

        const normalizedPlan = String(requestedPlan).toLowerCase();

        let variantId;
        if (normalizedPlan.includes('pro')) {
            variantId = process.env.LEMON_SQUEEZY_PRO_VARIANT_ID;
        } else if (normalizedPlan.includes('premium')) {
            variantId = process.env.LEMON_SQUEEZY_PREMIUM_VARIANT_ID;
        } else if (normalizedPlan.includes('unlimited')) {
            variantId = process.env.LEMON_SQUEEZY_UNLIMITED_VARIANT_ID;
        }

        if (!variantId) {
            return res.status(400).json({
                success: false,
                error: 'Invalid plan selected or Variant ID missing in environment variables.'
            });
        }

        const checkoutUrl = await createLemonSqueezyCheckout({
            variantId,
            workspaceId: activeWorkspaceId,
            userEmail,
            planName: requestedPlan
        });

        if (!checkoutUrl) {
            return res.status(500).json({
                success: false,
                error: 'Failed to generate Lemon Squeezy checkout session.'
            });
        }

        return res.status(200).json({
            success: true,
            url: checkoutUrl
        });
    } catch (error) {
        console.error('[Lemon Squeezy Checkout Controller Error]:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Internal server error.'
        });
    }
};

// LEMON SQUEEZY WEBHOOK HANDLER (ENTERPRISE HMAC-VERIFIED)
export const handleLemonSqueezyWebhook = async (req, res) => {
    try {
        // 1. CRITICAL SECURITY: Verify Lemon Squeezy HMAC-SHA256 signature
        if (!verifyLemonSqueezySignature(req)) {
            console.warn('[SECURITY] Rejected forged Lemon Squeezy webhook (invalid X-Signature).');
            return res.status(401).json({ success: false, error: 'Invalid webhook signature.' });
        }

        const event = req.body;
        const eventName = event?.meta?.event_name;

        console.log(`[Lemon Squeezy Webhook] Verified event: ${eventName}`);

        const validEvents = [
            'subscription_created',
            'subscription_updated',
            'subscription_payment_success',
            'subscription_payment_failed',
            'subscription_cancelled',
            'subscription_expired',
            'order_created'
        ];

        if (!validEvents.includes(eventName)) {
            return res.status(200).json({ success: true, message: 'Event ignored.' });
        }

        // 2. Extract metadata & IDs (correctly distinguishes subscription vs invoice vs order payloads)
        const customData = event?.meta?.custom_data || {};
        const attrs = event?.data?.attributes || {};
        const resourceType = String(event?.data?.type || '').toLowerCase();
        let workspaceId = customData.workspace_id || customData.org_id || null;

        const subscriptionId = attrs.subscription_id
            ? String(attrs.subscription_id)
            : resourceType === 'subscriptions' && event?.data?.id
                ? String(event.data.id)
                : null;

        const orderId = String(
            attrs.order_id ||
            attrs.first_subscription_item?.order_id ||
            attrs.order_number ||
            (resourceType === 'orders' && event?.data?.id ? event.data.id : '') ||
            ''
        );
        const renewsAt = attrs.renews_at || null;
        const rawStatus = String(attrs.status || 'active').toLowerCase();

        // 3. Fallback: Lookup via subscription ID on recurring / invoice events
        if (!workspaceId && subscriptionId) {
            const { data: existingAccount } = await supabase
                .from('billing_accounts')
                .select('org_id')
                .eq('meta_subscription_id', subscriptionId)
                .maybeSingle();

            if (existingAccount?.org_id) {
                workspaceId = existingAccount.org_id;
            }
        }

        // SECURITY FIX: Validate UUID before using in PostgREST .or() filter
        if (!workspaceId || typeof workspaceId !== 'string' || !UUID_REGEX.test(workspaceId)) {
            console.warn('[Warning] Missing or invalid workspace UUID in Lemon Squeezy webhook.');
            return res.status(200).json({ success: true, message: 'No valid target workspace identified.' });
        }

        // Load existing billing row first so invoice events without variant_id never downgrade existing plan
        const { data: existingRecord } = await supabase
            .from('billing_accounts')
            .select('id, meta_plan, meta_customers_limit, meta_subscription_id, meta_payment_id, meta_renews_at')
            .or(`org_id.eq.${workspaceId},workspace_id.eq.${workspaceId}`)
            .maybeSingle();

        // 4. Authoritative Plan & Limit Resolution (Prefer variant_id; preserve existing plan if invoice omits it)
        const eventVariantId = String(
            attrs.variant_id ||
            attrs.first_order_item?.variant_id ||
            attrs.first_subscription_item?.variant_id ||
            ''
        );

        const explicitPlanName = attrs.product_name || customData.plan_name || null;
        let targetPlan = existingRecord?.meta_plan || 'Grow Pro';
        let targetLimit = Number(existingRecord?.meta_customers_limit) || 500;

        if (eventVariantId && eventVariantId === String(process.env.LEMON_SQUEEZY_UNLIMITED_VARIANT_ID)) {
            targetPlan = 'Grow Unlimited';
            targetLimit = 5000;
        } else if (eventVariantId && eventVariantId === String(process.env.LEMON_SQUEEZY_PREMIUM_VARIANT_ID)) {
            targetPlan = 'Grow Premium';
            targetLimit = 1200;
        } else if (eventVariantId && eventVariantId === String(process.env.LEMON_SQUEEZY_PRO_VARIANT_ID)) {
            targetPlan = 'Grow Pro';
            targetLimit = 500;
        } else if (explicitPlanName) {
            targetPlan = explicitPlanName;
            const normalizedPlan = String(explicitPlanName).toLowerCase();
            if (normalizedPlan.includes('unlimited')) {
                targetLimit = 5000;
            } else if (normalizedPlan.includes('premium')) {
                targetLimit = 1200;
            } else if (normalizedPlan.includes('pro')) {
                targetLimit = 500;
            }
        }

              // 5. Strict Status Normalization (preserve paid access until ends_at; downgrade to active Free on expiry)
        const endsAt = attrs.ends_at || null;

        const isExpiredEvent =
            eventName === 'subscription_expired' ||
            rawStatus === 'expired';

        const isCancelledGraceEvent =
            !isExpiredEvent &&
            (eventName === 'subscription_cancelled' || rawStatus === 'cancelled');

        const isPaymentFailedEvent =
            !isExpiredEvent &&
            (eventName === 'subscription_payment_failed' ||
                rawStatus === 'past_due' ||
                rawStatus === 'unpaid');

        let targetStatus = 'active';
        if (isExpiredEvent) {
            targetPlan = 'Grow Free';
            targetStatus = 'active';
            targetLimit = 10;
        } else if (isPaymentFailedEvent) {
            targetStatus = 'past_due';
        } else if (isCancelledGraceEvent || ['paid', 'active', 'on_trial', 'trialing'].includes(rawStatus)) {
            targetStatus = 'active';
        }

        const nowIso = new Date().toISOString();
        let effectiveRenewsAt = renewsAt || existingRecord?.meta_renews_at || null;

        if (isExpiredEvent) {
            effectiveRenewsAt = null;
        } else if (isCancelledGraceEvent) {
            // Keep paid access until ends_at; RPC 48h expiry guard auto-stops if subscription_expired is missed
            effectiveRenewsAt = endsAt || effectiveRenewsAt;
        } else if (eventName === 'subscription_payment_success' && targetStatus === 'active' && !renewsAt) {
            // subscription-invoices payload omits renews_at; push safe floor forward until subscription_updated arrives
            effectiveRenewsAt = new Date(Date.now() + 32 * 24 * 60 * 60 * 1000).toISOString();
        }

        const updatePayload = {
            meta_plan: targetPlan,
            meta_status: targetStatus,
            meta_customers_limit: targetLimit,
            meta_subscription_id: subscriptionId || existingRecord?.meta_subscription_id || '',
            meta_payment_id: orderId || existingRecord?.meta_payment_id || '',
            meta_renews_at: effectiveRenewsAt,
            updated_at: nowIso
        };

        const isNewCycleEvent =
            targetStatus === 'active' &&
            (eventName === 'subscription_payment_success' ||
                eventName === 'subscription_created' ||
                eventName === 'order_created');

        const isLimitUpgrade =
            targetStatus === 'active' &&
            Boolean(existingRecord) &&
            targetLimit > (Number(existingRecord.meta_customers_limit) || 0);

        if (isNewCycleEvent || isExpiredEvent) {
            updatePayload.meta_customers_used = 0;
            updatePayload.billing_cycle_start = nowIso;
            updatePayload.meta_alert_80_sent_at = null;
            updatePayload.meta_alert_100_sent_at = null;
        } else if (isLimitUpgrade) {
            updatePayload.meta_alert_80_sent_at = null;
            updatePayload.meta_alert_100_sent_at = null;
        }


        // 6. Database Upsert/Update
        let dbResult;
        if (existingRecord) {
            dbResult = await supabase
                .from('billing_accounts')
                .update(updatePayload)
                .eq('id', existingRecord.id)
                .select();
        } else {
            dbResult = await supabase
                .from('billing_accounts')
                .insert({
                    ...updatePayload,
                    org_id: workspaceId,
                    workspace_id: workspaceId
                })
                .select();
        }

        if (dbResult.error) {
            console.error('[Supabase DB Error] Failed to update billing accounts:', dbResult.error.message);
            return res.status(500).json({ success: false, error: 'Database update failed.' });
        }

        // 7. Fire-and-forget Resend subscription lifecycle emails (deduped so initial signup sends 1 email)
        let emailEventType = null;
        if (eventName === 'subscription_created' && targetStatus === 'active') {
            emailEventType = 'activated';
        } else if (
            eventName === 'subscription_payment_success' &&
            String(attrs.billing_reason || '').toLowerCase() === 'renewal'
        ) {
            emailEventType = 'renewed';
        } else if (eventName === 'subscription_payment_failed') {
            emailEventType = 'payment_failed';
        } else if (eventName === 'subscription_cancelled' || eventName === 'subscription_expired') {
            emailEventType = 'canceled';
        }

        if (emailEventType) {
            sendSubscriptionEventEmail({
                orgId: workspaceId,
                eventType: emailEventType,
                product: 'meta',
                plan: targetPlan,
                limit: targetLimit,
                renewsAt: effectiveRenewsAt
            }).catch((emailErr) => {
                console.warn('[Lemon Squeezy Email Warn]:', emailErr.message);
            });
        }

        console.log(`[Success] Billing updated for workspace: ${workspaceId} | Status: ${targetStatus} | Plan: ${targetPlan}`);
        return res.status(200).json({ success: true, message: 'Billing updated successfully.' });
    } catch (error) {
        console.error('[Webhook Error] Processing failed:', error.message);
        return res.status(500).json({ success: false, error: 'Internal Server Error' });
    }
};
