import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { encryptToken, decryptToken } from '../utils/tokenCrypto.js';

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';
const SHOPIFY_DOMAIN_REGEX = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;
const SHOPIFY_TIMEOUT_MS = 15000;

export function normalizeShopifyDomain(rawShop) {
  if (!rawShop || typeof rawShop !== 'string') return null;
  let clean = rawShop
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!clean.includes('.')) {
    clean = `${clean}.myshopify.com`;
  }
  return SHOPIFY_DOMAIN_REGEX.test(clean) ? clean : null;
}

function assertValidShopDomain(rawShop) {
  const cleanShop = normalizeShopifyDomain(rawShop);
  if (!cleanShop) {
    throw new Error('Invalid Shopify store domain.');
  }
  return cleanShop;
}

function resolvePlainToken(accessToken) {
  if (!accessToken || typeof accessToken !== 'string') {
    throw new Error('Shopify access token is missing.');
  }
  return decryptToken(accessToken);
}

// 1. Exchange Shopify OAuth Code for Permanent Access Token
export const handleShopifyOAuthExchange = async (shop, code, orgId) => {
  try {
    const cleanShop = assertValidShopDomain(shop);
    const clientId = process.env.SHOPIFY_CLIENT_ID || process.env.SHOPIFY_API_KEY;
    const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || process.env.SHOPIFY_API_SECRET;

    if (!clientId || !clientSecret) {
      throw new Error('Shopify app credentials are missing on server.');
    }

    const response = await axios.post(
      `https://${cleanShop}/admin/oauth/access_token`,
      {
        client_id: clientId,
        client_secret: clientSecret,
        code
      },
      { timeout: SHOPIFY_TIMEOUT_MS }
    );

    const accessToken = response.data?.access_token;
    if (!accessToken) {
      throw new Error('Shopify did not return an access token.');
    }

    const { data: existingInteg } = await supabase
      .from('integrations')
      .select('id')
      .eq('org_id', orgId)
      .eq('platform', 'shopify')
      .maybeSingle();

    const payload = {
      org_id: orgId,
      platform: 'shopify',
      page_id: cleanShop,
      access_token: encryptToken(accessToken),
      is_connected: true,
      status: 'connected',
      updated_at: new Date().toISOString()
    };

    const { error } = existingInteg
      ? await supabase.from('integrations').update(payload).eq('id', existingInteg.id)
      : await supabase.from('integrations').insert(payload);

    if (error) throw error;

    return { success: true, shop: cleanShop };
  } catch (error) {
    console.error('[SHOPIFY OAUTH ERROR]:', error.response?.data || error.message);
    throw new Error('Failed to exchange Shopify access token.');
  }
};

// 2. Sync Products from Shopify directly into GROW Inventory Table
export const getShopifyProducts = async (shopDomain, accessToken, orgId) => {
  try {
    const cleanShop = assertValidShopDomain(shopDomain);
    const plainToken = resolvePlainToken(accessToken);

    const response = await axios.get(
      `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/products.json?limit=250`,
      {
        headers: {
          'X-Shopify-Access-Token': plainToken,
          'Content-Type': 'application/json'
        },
        timeout: SHOPIFY_TIMEOUT_MS
      }
    );

    const rawProducts = response.data?.products || [];
    const savedProducts = [];

    for (const p of rawProducts) {
      const primaryVariant = p.variants?.[0] || {};
      const primaryImage = p.images?.[0]?.src || null;
      const cleanDescription = (p.body_html || '').replace(/<[^>]*>?/gm, '').trim();

      const productPayload = {
        org_id: orgId,
        name: p.title,
        price: parseFloat(primaryVariant.price || 0),
        stock_status: (primaryVariant.inventory_quantity ?? 1) > 0 ? 'in_stock' : 'out_of_stock',
        description: cleanDescription || p.title,
        image_url: primaryImage,
        shopify_product_id: String(p.id),
        updated_at: new Date().toISOString()
      };

      const { data, error } = await supabase
        .from('products')
        .upsert(productPayload, { onConflict: 'org_id, shopify_product_id' })
        .select()
        .single();

      if (!error && data) {
        savedProducts.push(data);
      }
    }

    return savedProducts;
  } catch (error) {
    console.error('[SHOPIFY FETCH PRODUCTS ERROR]:', error.response?.data || error.message);
    return [];
  }
};

// 3. Create Draft/Confirmed Order safely in Shopify Store
export const createShopifyOrder = async (shopDomain, accessToken, orderData) => {
  try {
    const cleanShop = assertValidShopDomain(shopDomain);
    const plainToken = resolvePlainToken(accessToken);

    let lineItems = [];

    if (Array.isArray(orderData.products)) {
      lineItems = orderData.products.map((p) => ({
        title: p.name || p.title || 'Custom Product',
        quantity: parseInt(p.quantity, 10) || 1,
        price: String(p.price || orderData.totalPrice || '0.00')
      }));
    } else {
      lineItems = [
        {
          title: typeof orderData.products === 'string' ? orderData.products : 'AI Chat Order',
          quantity: parseInt(orderData.product_quantity, 10) || 1,
          price: String(orderData.totalPrice || orderData.total_amount || '0.00')
        }
      ];
    }

    const payload = {
      order: {
        line_items: lineItems,
        customer: {
          first_name: orderData.customer_name || orderData.customerName || 'Valued Customer',
          phone: orderData.phone_number || orderData.phone || undefined
        },
        shipping_address: {
          address1: orderData.delivery_address || orderData.address || 'Address provided in chat'
        },
        financial_status: 'pending'
      }
    };

    const response = await axios.post(
      `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/orders.json`,
      payload,
      {
        headers: {
          'X-Shopify-Access-Token': plainToken,
          'Content-Type': 'application/json'
        },
        timeout: SHOPIFY_TIMEOUT_MS
      }
    );

    return response.data?.order || null;
  } catch (error) {
    console.error('[SHOPIFY CREATE ORDER ERROR]:', error.response?.data || error.message);
    return null;
  }
};

// 4. Create Recurring App Subscription via GraphQL
export const createShopifySubscription = async (
  shopDomain,
  accessToken,
  planName,
  price,
  returnUrl
) => {
  const cleanShop = assertValidShopDomain(shopDomain);
  const plainToken = resolvePlainToken(accessToken);
  const isTestMode = process.env.SHOPIFY_BILLING_TEST_MODE === 'true';

    const query = `
    mutation AppSubscriptionCreate($name: String!, $returnUrl: URL!, $price: Decimal!, $test: Boolean) {
      appSubscriptionCreate(
        name: $name
        returnUrl: $returnUrl
        test: $test
        replacementBehavior: APPLY_IMMEDIATELY
        lineItems: [
          {
            plan: {
              appRecurringPricingDetails: {
                price: { amount: $price, currencyCode: USD }
                interval: EVERY_30_DAYS
              }
            }
          }
        ]
      ) {

        userErrors {
          field
          message
        }
        confirmationUrl
        appSubscription {
          id
          status
        }
      }
    }
  `;

  const variables = {
    name: planName,
    returnUrl,
    price: Number(price).toFixed(2),
    test: isTestMode
  };

  const response = await axios.post(
    `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    { query, variables },
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': plainToken
      },
      timeout: SHOPIFY_TIMEOUT_MS
    }
  );

  if (response.data?.errors?.length > 0) {
    throw new Error(response.data.errors[0].message || 'Shopify GraphQL billing error.');
  }

  const resData = response.data?.data?.appSubscriptionCreate;
  if (resData?.userErrors?.length > 0) {
    throw new Error(resData.userErrors[0].message);
  }
  if (!resData?.confirmationUrl) {
    throw new Error('Shopify did not return a billing confirmation URL.');
  }

  return resData.confirmationUrl;
};

// 5. Verify App Subscription Charge Directly Against Shopify Admin GraphQL API
export const verifyShopifySubscriptionCharge = async (shopDomain, accessToken, chargeId) => {
  const cleanShop = assertValidShopDomain(shopDomain);
  const plainToken = resolvePlainToken(accessToken);
  const cleanChargeId = String(chargeId || '').trim();

  if (!/^\d+$/.test(cleanChargeId)) {
    return null;
  }

  const query = `
    query VerifyAppSubscription($id: ID!) {
      node(id: $id) {
        ... on AppSubscription {
          id
          name
          status
          test
          createdAt
          currentPeriodEnd
          lineItems {
            plan {
              pricingDetails {
                ... on AppRecurringPricing {
                  interval
                  price {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
      }
    }
  `;

  const response = await axios.post(
    `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      query,
      variables: { id: `gid://shopify/AppSubscription/${cleanChargeId}` }
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': plainToken
      },
      timeout: SHOPIFY_TIMEOUT_MS
    }
  );

  if (response.data?.errors?.length > 0) {
    throw new Error(response.data.errors[0].message || 'Shopify GraphQL verification error.');
  }

  const node = response.data?.data?.node;
  if (!node) return null;

  const pricing = node.lineItems?.[0]?.plan?.pricingDetails || {};
  const amountRaw = pricing?.price?.amount;
  const currencyCode = pricing?.price?.currencyCode || 'USD';

  return {
    id: node.id,
    numericId: cleanChargeId,
    name: node.name,
    status: node.status,
    test: Boolean(node.test),
    createdAt: node.createdAt || null,
    currentPeriodEnd: node.currentPeriodEnd || null,
    interval: pricing?.interval || 'EVERY_30_DAYS',
    amount: amountRaw !== undefined ? Number(amountRaw) : -1,
    currencyCode
  };
};


const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000; // Refresh 5 mins before expiry

// 6. Auto-Refresh Expiring Shopify Access Token when needed (returns encrypted token)
export const getValidShopifyAccessToken = async (integration) => {
  const cleanShop = assertValidShopDomain(integration?.page_id);
  const rawAccessToken = integration?.access_token || integration?.credentials?.access_token;

  if (!rawAccessToken) {
    throw new Error('Shopify access token is missing.');
  }

  const expiresAtRaw = integration?.credentials?.token_expires_at;
  const encryptedRefreshToken = integration?.credentials?.refresh_token;
  const expiresAtMs = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN;
  const isExpiredOrExpiringSoon =
    Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs - TOKEN_REFRESH_BUFFER_MS;

  if (!isExpiredOrExpiringSoon || !encryptedRefreshToken) {
    return rawAccessToken;
  }

  const clientId = process.env.SHOPIFY_CLIENT_ID || process.env.SHOPIFY_API_KEY;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || process.env.SHOPIFY_API_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Shopify app credentials are missing on server.');
  }

  const plainRefreshToken = decryptToken(encryptedRefreshToken);
  const refreshParams = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: plainRefreshToken
  });

  const tokenRes = await axios.post(
    `https://${cleanShop}/admin/oauth/access_token`,
    refreshParams.toString(),
    {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: SHOPIFY_TIMEOUT_MS
    }
  );

  const newAccessToken = tokenRes.data?.access_token;
  if (!newAccessToken) {
    throw new Error('Failed to refresh Shopify access token.');
  }

  const newRefreshToken = tokenRes.data?.refresh_token || plainRefreshToken;
  const newExpiresIn = Number(tokenRes.data?.expires_in) || 3600;
  const newRefreshExpiresIn = Number(tokenRes.data?.refresh_token_expires_in) || null;

  const encryptedNewAccessToken = encryptToken(newAccessToken);
  const existingCredentials =
    integration?.credentials && typeof integration.credentials === 'object'
      ? { ...integration.credentials }
      : {};

  const updatedCredentials = {
    ...existingCredentials,
    refresh_token: encryptToken(newRefreshToken),
    token_expires_at: new Date(Date.now() + newExpiresIn * 1000).toISOString(),
    ...(newRefreshExpiresIn
      ? { refresh_token_expires_at: new Date(Date.now() + newRefreshExpiresIn * 1000).toISOString() }
      : {})
  };

  if (integration?.id) {
    await supabase
      .from('integrations')
      .update({
        access_token: encryptedNewAccessToken,
        credentials: updatedCredentials,
        updated_at: new Date().toISOString()
      })
      .eq('id', integration.id);
  } else if (integration?.org_id) {
    await supabase
      .from('integrations')
      .update({
        access_token: encryptedNewAccessToken,
        credentials: updatedCredentials,
        updated_at: new Date().toISOString()
      })
      .eq('org_id', integration.org_id)
      .eq('platform', 'shopify');
  }

  return encryptedNewAccessToken;
};

// 7. Fetch Current Active App Subscriptions for a Store (used by monthly sync worker)
export const getActiveShopifySubscriptions = async (shopDomain, accessToken) => {
  const cleanShop = assertValidShopDomain(shopDomain);
  const plainToken = resolvePlainToken(accessToken);

  const query = `
    query CurrentAppSubscriptions {
      currentAppInstallation {
        activeSubscriptions {
          id
          name
          status
          test
          createdAt
          currentPeriodEnd
          lineItems {
            plan {
              pricingDetails {
                ... on AppRecurringPricing {
                  interval
                  price {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
        }
      }
    }
  `;

  const response = await axios.post(
    `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    { query },
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': plainToken
      },
      timeout: SHOPIFY_TIMEOUT_MS
    }
  );

  if (response.data?.errors?.length > 0) {
    throw new Error(response.data.errors[0].message || 'Shopify GraphQL subscription query error.');
  }

  const subs = response.data?.data?.currentAppInstallation?.activeSubscriptions || [];
  return subs.map((node) => {
    const pricing = node.lineItems?.[0]?.plan?.pricingDetails || {};
    const amountRaw = pricing?.price?.amount;
    const idStr = String(node.id || '');
    const numericId = idStr.includes('/') ? idStr.split('/').pop() : idStr;

    return {
      id: node.id,
      numericId: /^\d+$/.test(numericId) ? numericId : null,
      name: node.name,
      status: node.status,
      test: Boolean(node.test),
      createdAt: node.createdAt || null,
      currentPeriodEnd: node.currentPeriodEnd || null,
      interval: pricing?.interval || 'EVERY_30_DAYS',
      amount: amountRaw !== undefined ? Number(amountRaw) : -1,
      currencyCode: pricing?.price?.currencyCode || 'USD'
    };
  });
};
