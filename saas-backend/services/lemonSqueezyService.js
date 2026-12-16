// saas-backend/services/lemonSqueezyService.js
const LEMON_SQUEEZY_API_BASE = 'https://api.lemonsqueezy.com/v1';
const LEMON_SQUEEZY_TIMEOUT_MS = 10000;

function getLemonHeaders(apiKey) {
  return {
    Accept: 'application/vnd.api+json',
    'Content-Type': 'application/vnd.api+json',
    Authorization: `Bearer ${apiKey}`
  };
}

// 1. Lemon Squeezy Checkout URL Generator
export const createLemonSqueezyCheckout = async ({ variantId, workspaceId, userEmail, planName }) => {
  const apiKey = process.env.LEMON_SQUEEZY_API_KEY;
  const storeId = process.env.LEMON_SQUEEZY_STORE_ID;

  if (!apiKey || !storeId) {
    return `${process.env.BACKEND_URL}/api/v1/settings/billing/mock-success?workspaceId=${workspaceId}&plan=${planName}`;
  }

  const response = await fetch(`${LEMON_SQUEEZY_API_BASE}/checkouts`, {
    method: 'POST',
    headers: getLemonHeaders(apiKey),
    body: JSON.stringify({
      data: {
        type: 'checkouts',
        attributes: {
          checkout_data: {
            email: userEmail,
            custom: {
              workspace_id: workspaceId,
              plan_name: planName
            }
          },
                  product_options: {
            redirect_url: `${process.env.FRONTEND_URL || 'https://growcorebot.com'}/settings?tab=billing&billing=success`,
            receipt_button_text: 'Go to Billing Dashboard'
          }

        },
        relationships: {
          store: {
            data: {
              type: 'stores',
              id: storeId.toString()
            }
          },
          variant: {
            data: {
              type: 'variants',
              id: variantId.toString()
            }
          }
        }
      }
    }),
    signal: AbortSignal.timeout(LEMON_SQUEEZY_TIMEOUT_MS)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    console.error(`[Lemon Squeezy Checkout Error] HTTP ${response.status}:`, errText.slice(0, 300));
    return null;
  }

  const json = await response.json();
  return json?.data?.attributes?.url || null;
};

// 2. Fetch live subscription details (used to retrieve authoritative renews_at on invoice events)
export const getLemonSqueezySubscription = async (subscriptionId) => {
  const apiKey = process.env.LEMON_SQUEEZY_API_KEY;
  const cleanId = String(subscriptionId || '').trim();

  if (!apiKey || !/^\d+$/.test(cleanId)) {
    return null;
  }

  try {
    const response = await fetch(`${LEMON_SQUEEZY_API_BASE}/subscriptions/${cleanId}`, {
      method: 'GET',
      headers: getLemonHeaders(apiKey),
      signal: AbortSignal.timeout(LEMON_SQUEEZY_TIMEOUT_MS)
    });

    if (!response.ok) {
      return null;
    }

    const json = await response.json();
    const attrs = json?.data?.attributes || {};
     return {
      id: cleanId,
      status: attrs.status ? String(attrs.status).toLowerCase() : null,
      renewsAt: attrs.renews_at || null,
      endsAt: attrs.ends_at || null,
      variantId: attrs.variant_id ? String(attrs.variant_id) : null,
      productName: attrs.product_name || null,
      customerPortalUrl: attrs.urls?.customer_portal || null,
      updatePaymentMethodUrl: attrs.urls?.update_payment_method || null
    };

  } catch (err) {
    console.warn(`[Lemon Squeezy Fetch Sub Warn] (${cleanId}):`, err.message);
    return null;
  }
};

// 3. Cancel superseded subscription automatically after mid-month renew/upgrade (prevents double-billing)
export const cancelLemonSqueezySubscription = async (subscriptionId) => {
  const apiKey = process.env.LEMON_SQUEEZY_API_KEY;
  const cleanId = String(subscriptionId || '').trim();

  if (!apiKey || !/^\d+$/.test(cleanId)) {
    return { canceled: false, reason: 'missing_key_or_invalid_id' };
  }

  try {
    const response = await fetch(`${LEMON_SQUEEZY_API_BASE}/subscriptions/${cleanId}`, {
      method: 'DELETE',
      headers: getLemonHeaders(apiKey),
      signal: AbortSignal.timeout(LEMON_SQUEEZY_TIMEOUT_MS)
    });

    if (response.ok || response.status === 404 || response.status === 422) {
      console.log(`[Lemon Squeezy] Superseded subscription ${cleanId} canceled (HTTP ${response.status}).`);
      return { canceled: true, status: response.status };
    }

    const errText = await response.text().catch(() => '');
    console.warn(
      `[Lemon Squeezy Cancel Warn] Sub ${cleanId} HTTP ${response.status}:`,
      errText.slice(0, 250)
    );
    return { canceled: false, status: response.status };
  } catch (err) {
    console.warn(`[Lemon Squeezy Cancel Warn] Sub ${cleanId}:`, err.message);
    return { canceled: false, reason: err.message };
  }
};
