// saas-backend/services/emailService.js
import { supabase } from '../config/supabase.js';

const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_TIMEOUT_MS = 8000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getFrontendUrl() {
  return (process.env.FRONTEND_URL || 'https://growcorebot.com').replace(/\/+$/, '');
}

function getFromAddress() {
  return (
    process.env.RESEND_FROM_EMAIL ||
    process.env.EMAIL_FROM ||
    'GROW Core <hello@growcorebot.com>'
  ).trim();
}


function formatDateReadable(isoValue) {
  if (!isoValue) return null;
  const parsed = new Date(isoValue);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function renderEmailShell({ preheader, badge, badgeBg, badgeColor, heading, bodyHtml, ctaLabel, ctaUrl }) {
  const safePreheader = escapeHtml(preheader || heading);
  const safeBadge = escapeHtml(badge || 'GROW BILLING');
  const safeHeading = escapeHtml(heading);
  const safeCtaLabel = ctaLabel ? escapeHtml(ctaLabel) : '';
  const safeCtaUrl = ctaUrl ? escapeHtml(ctaUrl) : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeHeading}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${safePreheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px 16px 28px;border-bottom:1px solid #f1f5f9;">
              <span style="font-size:16px;font-weight:700;letter-spacing:0.4px;color:#0f172a;">GROW</span>
              <span style="float:right;display:inline-block;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:600;background:${badgeBg || '#eff6ff'};color:${badgeColor || '#1d4ed8'};">${safeBadge}</span>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 14px 0;font-size:20px;line-height:1.35;color:#0f172a;">${safeHeading}</h1>
              <div style="font-size:14px;line-height:1.65;color:#334155;">
                ${bodyHtml}
              </div>
              ${
                safeCtaLabel && safeCtaUrl
                  ? `<div style="margin-top:24px;">
                      <a href="${safeCtaUrl}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 20px;border-radius:8px;">${safeCtaLabel}</a>
                    </div>`
                  : ''
              }
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background:#f8fafc;border-top:1px solid #f1f5f9;font-size:12px;color:#64748b;">
              You are receiving this account notification from Grow (growcorebot.com).
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Resolves the workspace owner/billing recipient email and workspace name strictly by org_id.
 */
async function resolveTenantRecipient(orgId) {
  if (!orgId || !UUID_REGEX.test(String(orgId).trim())) {
    return { email: null, workspaceName: 'Your Workspace' };
  }

  const cleanOrgId = String(orgId).trim();
  let workspaceName = 'Your Workspace';
  let fallbackSupportEmail = null;

  try {
    const { data: org } = await supabase
      .from('organizations')
      .select('name, support_email')
      .eq('id', cleanOrgId)
      .maybeSingle();

    if (org?.name) workspaceName = String(org.name).trim();
    if (org?.support_email && String(org.support_email).includes('@')) {
      fallbackSupportEmail = String(org.support_email).trim();
    }

    // 1. Prefer workspace owner/admin from organization_members
    const { data: members } = await supabase
      .from('organization_members')
      .select('user_id, email, role')
      .eq('org_id', cleanOrgId)
      .in('role', ['owner', 'admin']);

    if (Array.isArray(members) && members.length > 0) {
      const sorted = [...members].sort((a, b) => {
        const aOwner = String(a.role || '').toLowerCase() === 'owner' ? 0 : 1;
        const bOwner = String(b.role || '').toLowerCase() === 'owner' ? 0 : 1;
        return aOwner - bOwner;
      });

      for (const m of sorted) {
        if (m.email && String(m.email).includes('@')) {
          return { email: String(m.email).trim(), workspaceName };
        }
        if (m.user_id) {
          const { data: authUser } = await supabase.auth.admin.getUserById(m.user_id);
          if (authUser?.user?.email) {
            return { email: authUser.user.email.trim(), workspaceName };
          }
        }
      }
    }

    // 2. Fallback to profiles linked to this org_id
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, email')
      .eq('org_id', cleanOrgId)
      .order('role', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (profile?.email && String(profile.email).includes('@')) {
      return { email: String(profile.email).trim(), workspaceName };
    }

    if (profile?.id) {
      const { data: authUser } = await supabase.auth.admin.getUserById(profile.id);
      if (authUser?.user?.email) {
        return { email: authUser.user.email.trim(), workspaceName };
      }
    }
  } catch (err) {
    console.warn('[EMAIL RECIPIENT LOOKUP WARN]:', err.message);
  }

  return { email: fallbackSupportEmail, workspaceName };
}

/**
 * Low-level Resend email sender (fail-safe; never throws).
 */
export const sendEmail = async ({ to, subject, html, text }) => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[EMAIL SKIP] RESEND_API_KEY is not configured.');
    return { sent: false, reason: 'missing_api_key' };
  }

  if (!to || !String(to).includes('@')) {
    console.warn('[EMAIL SKIP] Invalid or missing recipient email.');
    return { sent: false, reason: 'missing_recipient' };
  }

  try {
    const response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: getFromAddress(),
        to: [String(to).trim()],
        subject: String(subject || 'Grow Notification'),
        html,
        text,
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`[EMAIL SEND ERROR] Resend HTTP ${response.status}:`, errBody.slice(0, 300));
      return { sent: false, reason: `http_${response.status}` };
    }

    const data = await response.json().catch(() => ({}));
    console.log(`[EMAIL SENT] To: ${to} | Subject: ${subject} | ID: ${data?.id || 'ok'}`);
    return { sent: true, id: data?.id || null };
  } catch (err) {
    console.error('[EMAIL SEND ERROR]:', err.message);
    return { sent: false, reason: err.message };
  }
};

/**
 * Sends 80% warning or 100% limit-reached quota email (called once per billing cycle via RPC flag).
 */
export const sendQuotaAlertEmail = async ({
  orgId,
  product = 'meta',
  threshold = '80',
  used = 0,
  limit = 0,
  plan = 'Grow Free',
}) => {
  try {
    const { email, workspaceName } = await resolveTenantRecipient(orgId);
    if (!email) {
      console.warn(`[QUOTA EMAIL SKIP] No owner email found for org ${orgId}`);
      return { sent: false, reason: 'no_recipient' };
    }

    const isShopify = String(product).toLowerCase() === 'shopify';
    const is100 = String(threshold) === '100';
    const channelLabel = isShopify ? 'Shopify Storefront AI' : 'Meta Channels AI (Messenger, Instagram & WhatsApp)';
    const unitLabel = isShopify ? 'messages' : 'customer credits';
    const billingUrl = `${getFrontendUrl()}/settings`;

    const subject = is100
      ? `Action required: ${channelLabel} quota reached (100%) — ${workspaceName}`
      : `Heads up: You have used 80% of your ${channelLabel} quota — ${workspaceName}`;

          const isFreePlan = String(plan || '').toLowerCase().includes('free');
    const pausedStatusLine = isFreePlan
      ? 'Your one-time free trial is complete. Automated AI replies are paused until you choose a paid plan.'
      : 'Automated AI replies are paused until you renew/upgrade a plan or your next billing cycle resets.';

    const bodyHtml = is100
      ? `<p style="margin:0 0 12px 0;">Your workspace <strong>${escapeHtml(workspaceName)}</strong> has reached <strong>100%</strong> of its current <strong>${escapeHtml(plan)}</strong> allocation for ${escapeHtml(channelLabel)}.</p>
         <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;">
           <tr>
             <td style="padding:14px 16px;font-size:13px;color:#991b1b;">
               <strong>Usage:</strong> ${escapeHtml(used)} / ${escapeHtml(limit)} ${escapeHtml(unitLabel)}<br/>
               <strong>Status:</strong> ${escapeHtml(pausedStatusLine)}
             </td>
           </tr>
         </table>
         <p style="margin:0;">Renew or upgrade your plan anytime from your Billing Settings to resume automated customer replies immediately.</p>`

     : `<p style="margin:0 0 12px 0;">Your workspace <strong>${escapeHtml(workspaceName)}</strong> has used <strong>${escapeHtml(used)} of ${escapeHtml(limit)} ${escapeHtml(unitLabel)}</strong> (80%+) on your <strong>${escapeHtml(plan)}</strong> plan for ${escapeHtml(channelLabel)}.</p>
         <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
           <tr>
             <td style="padding:14px 16px;font-size:13px;color:#92400e;">
               <strong>Current Usage:</strong> ${escapeHtml(used)} / ${escapeHtml(limit)} ${escapeHtml(unitLabel)}<br/>
               <strong>Plan:</strong> ${escapeHtml(plan)}
             </td>
           </tr>
         </table>
         <p style="margin:0;">Consider upgrading before you hit 100% so your store's AI assistant stays active without interruption.</p>`;

    const html = renderEmailShell({
      preheader: subject,
      badge: is100 ? 'QUOTA REACHED' : '80% QUOTA ALERT',
      badgeBg: is100 ? '#fee2e2' : '#fef3c7',
      badgeColor: is100 ? '#b91c1c' : '#b45309',
      heading: is100 ? 'Your AI quota has reached 100%' : 'You have used 80% of your AI quota',
      bodyHtml,
      ctaLabel: 'Upgrade Plan in Billing',
      ctaUrl: billingUrl,
    });

    const text = is100
      ? `${workspaceName} has reached 100% of its ${plan} quota (${used}/${limit} ${unitLabel}) for ${channelLabel}. Automated AI replies are paused. Upgrade here: ${billingUrl}`
      : `${workspaceName} has used ${used}/${limit} ${unitLabel} (80%+) on ${plan} for ${channelLabel}. Upgrade anytime here: ${billingUrl}`;

    return await sendEmail({ to: email, subject, html, text });
  } catch (err) {
    console.error('[QUOTA EMAIL ERROR]:', err.message);
    return { sent: false, reason: err.message };
  }
};

/**
 * Sends subscription lifecycle emails (activated, renewed, payment_failed, canceled).
 */
export const sendSubscriptionEventEmail = async ({
  orgId,
  eventType = 'activated',
  product = 'meta',
  plan = 'Grow Pro',
  limit = null,
  renewsAt = null,
}) => {
  try {
    const { email, workspaceName } = await resolveTenantRecipient(orgId);
    if (!email) {
      console.warn(`[SUBSCRIPTION EMAIL SKIP] No owner email found for org ${orgId}`);
      return { sent: false, reason: 'no_recipient' };
    }

    const isShopify = String(product).toLowerCase() === 'shopify';
    const productLabel = isShopify ? 'Shopify Storefront AI' : 'Meta Channels AI';
    const unitLabel = isShopify ? 'messages / month' : 'customer credits / month';
    const billingUrl = `${getFrontendUrl()}/settings`;
    const renewDateStr = formatDateReadable(renewsAt);

    let badge = 'SUBSCRIPTION';
    let badgeBg = '#ecfdf5';
    let badgeColor = '#047857';
    let heading = `Your ${plan} subscription is active`;
    let subject = `Subscription confirmed: ${plan} — ${workspaceName}`;
    let ctaLabel = 'Open Billing Settings';
    let bodyHtml = '';
    let text = '';

    if (eventType === 'renewed') {
      badge = 'RENEWED';
      heading = `Your ${plan} plan has renewed`;
      subject = `Subscription renewed: ${plan} — ${workspaceName}`;
      bodyHtml = `<p style="margin:0 0 12px 0;">Your payment succeeded and your <strong>${escapeHtml(plan)}</strong> quota for <strong>${escapeHtml(workspaceName)}</strong> (${escapeHtml(productLabel)}) has been reset for the new billing cycle.</p>
        <p style="margin:0;">${limit ? `<strong>Monthly Allocation:</strong> ${escapeHtml(limit)} ${escapeHtml(unitLabel)}<br/>` : ''}${renewDateStr ? `<strong>Next Renewal Date:</strong> ${escapeHtml(renewDateStr)}` : ''}</p>`;
      text = `Your ${plan} plan for ${workspaceName} (${productLabel}) has renewed and your usage quota has been reset. Manage billing: ${billingUrl}`;
    } else if (eventType === 'payment_failed') {
      badge = 'PAYMENT FAILED';
      badgeBg = '#fee2e2';
      badgeColor = '#b91c1c';
      heading = 'Action required: Subscription payment failed';
      subject = `Payment failed for ${plan} — ${workspaceName}`;
      ctaLabel = 'Update Payment Method';
      bodyHtml = `<p style="margin:0 0 12px 0;">We could not process the latest subscription payment for <strong>${escapeHtml(workspaceName)}</strong> (${escapeHtml(plan)} — ${escapeHtml(productLabel)}).</p>
        <p style="margin:0;">Please update your billing details to avoid any interruption to your automated customer support.</p>`;
      text = `Payment failed for ${workspaceName} (${plan}). Please update your payment method in Billing Settings: ${billingUrl}`;

        } else if (eventType === 'canceled') {
      badge = 'CANCELED';
      badgeBg = '#f1f5f9';
      badgeColor = '#475569';
      heading = 'Your subscription has ended';
      subject = `Subscription ended — ${workspaceName}`;
      ctaLabel = 'Renew Plan to Resume AI';
      bodyHtml = `<p style="margin:0 0 12px 0;">The ${escapeHtml(productLabel)} subscription for <strong>${escapeHtml(workspaceName)}</strong> is no longer active, and automated AI replies are now paused.</p>
        <p style="margin:0;">Renew or choose any plan from your Billing Settings anytime to resume automated customer support immediately.</p>`;
      text = `Your ${productLabel} subscription for ${workspaceName} is no longer active and AI replies are paused. Renew anytime here: ${billingUrl}`;

    } else {
      badge = 'ACTIVE';
      bodyHtml = `<p style="margin:0 0 12px 0;">Thank you for upgrading <strong>${escapeHtml(workspaceName)}</strong> to <strong>${escapeHtml(plan)}</strong> for ${escapeHtml(productLabel)}.</p>
        <p style="margin:0;">${limit ? `<strong>Monthly Allocation:</strong> ${escapeHtml(limit)} ${escapeHtml(unitLabel)}<br/>` : ''}${renewDateStr ? `<strong>Next Renewal Date:</strong> ${escapeHtml(renewDateStr)}` : ''}</p>`;
      text = `Your ${plan} plan for ${workspaceName} (${productLabel}) is now active. Manage billing: ${billingUrl}`;
    }

    const html = renderEmailShell({
      preheader: subject,
      badge,
      badgeBg,
      badgeColor,
      heading,
      bodyHtml,
      ctaLabel,
      ctaUrl: billingUrl,
    });

    return await sendEmail({ to: email, subject, html, text });
  } catch (err) {
    console.error('[SUBSCRIPTION EMAIL ERROR]:', err.message);
    return { sent: false, reason: err.message };
  }
};
