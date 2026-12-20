import crypto from 'node:crypto';
import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import { handleCustomerMessage, transcribeAudioWithGroq } from '../services/aiAgentService.js';
import { generateEmbedding, buildProductEmbeddingText } from '../services/ragService.js';
import { checkAndIncrementShopifyUsage, refundShopifyUsage } from '../services/usageService.js';
import { sendSubscriptionEventEmail } from '../services/emailService.js';
import * as shopifyService from '../services/shopifyService.js';
import { encryptToken } from '../utils/tokenCrypto.js';
import {
  getIntegrationByChannel,
  getIntegrationByIdCached,
  getBotConfigCached,
  getStoreProductsCached,
  invalidateIntegrationCache,
  invalidateProductsCache,
} from '../services/cacheService.js';


const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const BILLING_STATE_TTL_MS = 60 * 60 * 1000; // 60 minutes
const CHARGE_REPLAY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Confirmed authoritative server-side Shopify plan catalog (NEVER trust req.body.price)
export const SHOPIFY_PLANS = {
  pro: { key: 'pro', name: 'Grow Pro', price: 15, limit: 2000 },
  premium: { key: 'premium', name: 'Grow Premium', price: 30, limit: 5000 },
  unlimited: { key: 'unlimited', name: 'Grow Unlimited', price: 60, limit: 10000 }
};

export function resolveShopifyPlan(rawPlanName) {
  const normalized = String(rawPlanName || '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('unlimited') || normalized === '60') return SHOPIFY_PLANS.unlimited;
  if (normalized.includes('premium') || normalized === '30') return SHOPIFY_PLANS.premium;
  if (normalized.includes('pro') || normalized === '15') return SHOPIFY_PLANS.pro;
  return null;
}

// Local-dev-only fallback if local Redis is not running (Production strictly requires Redis)
const devUsedKeysFallback = new Map();
const devBillingStatesFallback = new Map();

async function saveBillingState(stateId, payloadObj, ttlMs) {
  const redisKey = `shopify:billing:state:${stateId}`;
  const serialized = JSON.stringify(payloadObj);
  try {
    await redisCommandWithTimeout(() =>
      redisConnection.set(redisKey, serialized, 'PX', ttlMs)
    );
  } catch (err) {
    if (IS_PRODUCTION) {
      console.error('[SHOPIFY REDIS ERROR] Billing state save failed:', err.message);
      throw new Error('Billing state storage unavailable.');
    }
    devBillingStatesFallback.set(redisKey, { data: payloadObj, exp: Date.now() + ttlMs });
  }
}

async function loadBillingState(stateId) {
  const redisKey = `shopify:billing:state:${stateId}`;
  let raw = null;
  try {
    raw = await redisCommandWithTimeout(() => redisConnection.get(redisKey));
  } catch (err) {
    if (IS_PRODUCTION) {
      console.error('[SHOPIFY REDIS ERROR] Billing state load failed:', err.message);
      throw new Error('Billing state verification unavailable.');
    }
    const entry = devBillingStatesFallback.get(redisKey);
    if (entry && Date.now() <= entry.exp) return entry.data;
    devBillingStatesFallback.delete(redisKey);
    return null;
  }

  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function deleteBillingState(stateId) {
  const redisKey = `shopify:billing:state:${stateId}`;
  try {
    await redisCommandWithTimeout(() => redisConnection.del(redisKey));
  } catch {
    devBillingStatesFallback.delete(redisKey);
  }
}

async function redisCommandWithTimeout(fn, timeoutMs = 2000) {
  return Promise.race([
    fn(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Redis command timeout')), timeoutMs))
  ]);
}

async function isKeyConsumed(redisKey) {
  try {
    const exists = await redisCommandWithTimeout(() => redisConnection.exists(redisKey));
    return exists === 1;
  } catch (err) {
    if (IS_PRODUCTION) {
      console.error('[SHOPIFY REDIS ERROR] State existence check failed:', err.message);
      throw new Error('State verification service unavailable.');
    }
    const exp = devUsedKeysFallback.get(redisKey);
    if (exp && Date.now() <= exp) return true;
    devUsedKeysFallback.delete(redisKey);
    return false;
  }
}

// Atomic single-use lock: returns true ONLY on first consumption, false if already used
async function consumeKeyOnce(redisKey, ttlMs) {
  try {
    const result = await redisCommandWithTimeout(() =>
      redisConnection.set(redisKey, '1', 'PX', ttlMs, 'NX')
    );
    return result === 'OK';
  } catch (err) {
    if (IS_PRODUCTION) {
      console.error('[SHOPIFY REDIS ERROR] Atomic state consume failed:', err.message);
      throw new Error('State verification service unavailable.');
    }
    const exp = devUsedKeysFallback.get(redisKey);
    if (exp && Date.now() <= exp) return false;
    devUsedKeysFallback.set(redisKey, Date.now() + ttlMs);
    return true;
  }
}

function getSigningSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for Shopify state signing.');
  return secret;
}

function signStateToken(payloadObj, ttlMs) {
  const payload = Buffer.from(
    JSON.stringify({
      ...payloadObj,
      exp: Date.now() + ttlMs,
      n: crypto.randomBytes(12).toString('hex')
    }),
    'utf8'
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');

  return `${payload}.${sig}`;
}

function verifyStateSignature(token) {
  if (!token || typeof token !== 'string') return null;

  let decoded = token.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return null;
  }

  const parts = decoded.split('.');
  if (parts.length !== 2) return null;

  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!data?.exp || !data?.n || Date.now() > data.exp) return null;
  return data;
}

// Official Shopify OAuth HMAC verification (escapes %, &, = in keys; %, & in values; supports arrays)
function escapeShopifyHmacKey(key) {
  return String(key).replace(/%/g, '%25').replace(/&/g, '%26').replace(/=/g, '%3D');
}

function escapeShopifyHmacValue(val) {
  if (Array.isArray(val)) {
    const items = val.map((v) => `"${String(v ?? '').replace(/%/g, '%25').replace(/&/g, '%26')}"`);
    return `[${items.join(', ')}]`;
  }
  return String(val ?? '').replace(/%/g, '%25').replace(/&/g, '%26');
}

function verifyShopifyOAuthHmac(queryObj, clientSecret) {
  const { hmac } = queryObj || {};
  if (!hmac || typeof hmac !== 'string' || !clientSecret) return false;

  const message = Object.keys(queryObj)
    .filter((key) => key !== 'hmac' && key !== 'signature')
    .sort()
    .map((key) => `${escapeShopifyHmacKey(key)}=${escapeShopifyHmacValue(queryObj[key])}`)
    .join('&');

  const expectedHmac = crypto
    .createHmac('sha256', clientSecret)
    .update(message, 'utf8')
    .digest('hex');

  const sigBuf = Buffer.from(hmac.toLowerCase(), 'utf8');
  const expBuf = Buffer.from(expectedHmac.toLowerCase(), 'utf8');
  return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
}

// Consistent pgvector embedding format across both initial sync and real-time webhooks
function normalizeEmbedding(embedding) {
  return Array.isArray(embedding) && embedding.length > 0 ? embedding : null;
}

async function resolveOrgIdFromSupabaseToken(jwtToken) {
  if (!jwtToken || typeof jwtToken !== 'string') return null;
  const { data: userData, error } = await supabase.auth.getUser(jwtToken);
  if (error || !userData?.user?.id) return null;

  const userId = userData.user.id;

  const { data: member } = await supabase
    .from('organization_members')
    .select('org_id')
    .eq('user_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (member?.org_id) return member.org_id;

  const { data: profile } = await supabase
    .from('profiles')
    .select('org_id')
    .eq('id', userId)
    .maybeSingle();

  return profile?.org_id || null;
}


async function buildSignedBillingReturnUrl(workspaceId, planConfig) {
  const backendUrl = (process.env.BACKEND_URL || 'https://api.growcorebot.com').replace(/\/+$/, '');
  const stateId = crypto.randomBytes(24).toString('base64url');
  const statePayload = {
    o: workspaceId,
    planKey: planConfig.key,
    t: 'shopify_billing',
    exp: Date.now() + BILLING_STATE_TTL_MS,
    n: stateId
  };

  await saveBillingState(stateId, statePayload, BILLING_STATE_TTL_MS);
  return `${backendUrl}/api/v1/shopify/billing/callback?bs=${encodeURIComponent(stateId)}`;
}

// =========================================================================
// 1. BEGIN AUTH: Redirect to Shopify OAuth (Signed State — Zero JWT Leak)
// =========================================================================
export const beginShopifyAuth = async (req, res) => {
  try {
    const cleanShop = shopifyService.normalizeShopifyDomain(req.query.shop);
    if (!cleanShop) {
      return res.status(400).json({ success: false, error: 'A valid .myshopify.com domain is required.' });
    }

    const rawToken =
      req.query.token ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.split(' ')[1]
        : null);

    // Verify Supabase JWT server-side right now; NEVER put raw JWT in OAuth state
    let verifiedOrgId = req.orgId || null;
    if (!verifiedOrgId && rawToken) {
      verifiedOrgId = await resolveOrgIdFromSupabaseToken(String(rawToken));
      if (!verifiedOrgId) {
        return res.status(401).json({ success: false, error: 'Invalid or expired session token.' });
      }
    }

    const scopes = process.env.SHOPIFY_SCOPES || 'read_products,write_products,read_orders,write_orders';
    const backendUrl = (process.env.BACKEND_URL || 'https://api.growcorebot.com').replace(/\/+$/, '');
    const redirectUri = `${backendUrl}/api/v1/shopify/callback`;
    const clientId = process.env.SHOPIFY_CLIENT_ID || process.env.SHOPIFY_API_KEY;

    if (!clientId) {
      throw new Error('SHOPIFY_CLIENT_ID is missing.');
    }

    const signedState = signStateToken(
      {
        o: verifiedOrgId,
        s: cleanShop,
        bot: !verifiedOrgId,
        t: 'shopify_oauth'
      },
      OAUTH_STATE_TTL_MS
    );

    const installUrl =
      `https://${cleanShop}/admin/oauth/authorize` +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&scope=${encodeURIComponent(scopes)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&state=${encodeURIComponent(signedState)}`;

    return res.redirect(installUrl);
  } catch (error) {
    console.error('[shopifyController] Error starting OAuth:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to initiate Shopify authorization.' });
  }
};

// =========================================================================
// 2. CALLBACK: Verify Shopify HMAC + Redis Single-Use State & Sync Products
// =========================================================================
export const handleShopifyCallback = async (req, res) => {
  try {
    const { code, shop, state, host } = req.query;
    const cleanShopDomain = shopifyService.normalizeShopifyDomain(shop);

    if (!code || !cleanShopDomain || !state) {
      return res.status(400).send('Missing or invalid OAuth callback parameters.');
    }

    const clientId = process.env.SHOPIFY_CLIENT_ID || process.env.SHOPIFY_API_KEY;
    const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || process.env.SHOPIFY_API_SECRET;

    if (!clientId || !clientSecret) {
      throw new Error('Shopify app credentials are missing on server.');
    }

    // Step A: Verify Shopify OAuth HMAC signature
    if (!verifyShopifyOAuthHmac(req.query, clientSecret)) {
      console.warn('[shopifyController] Invalid Shopify OAuth HMAC for shop:', cleanShopDomain);
      return res.status(403).send('Invalid Shopify HMAC signature.');
    }

    // Step B: Verify signed state & atomically consume nonce in Redis
    const stateData = verifyStateSignature(String(state));
    if (!stateData || stateData.t !== 'shopify_oauth' || stateData.s !== cleanShopDomain) {
      return res.status(403).send('Invalid or expired OAuth state. Please try connecting again.');
    }

    const consumed = await consumeKeyOnce(
      `shopify:oauth:used:${stateData.n}`,
      Math.max(stateData.exp - Date.now(), 60_000)
    );
    if (!consumed) {
      return res.status(403).send('OAuth state has already been used. Please try connecting again.');
    }

    // Step C: Resolve verified org_id (NEVER write shop domain into org_id UUID column)
    let targetOrgId = stateData.o || null;

    if (!targetOrgId) {
      const { data: existingShop } = await supabase
        .from('integrations')
        .select('org_id')
        .eq('platform', 'shopify')
        .eq('page_id', cleanShopDomain)
        .maybeSingle();

      targetOrgId = existingShop?.org_id || null;
    }

    // Step D: Exchange code with Shopify for expiring offline access token + refresh token
    const tokenParams = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: String(code),
      expiring: '1'
    });

    const tokenResponse = await axios.post(
      `https://${cleanShopDomain}/admin/oauth/access_token`,
      tokenParams.toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000
      }
    );

    const accessToken = tokenResponse.data?.access_token;
    const refreshToken = tokenResponse.data?.refresh_token || null;
    const expiresIn = Number(tokenResponse.data?.expires_in) || null;
    const refreshTokenExpiresIn = Number(tokenResponse.data?.refresh_token_expires_in) || null;

    if (!accessToken) {
      throw new Error('Failed to retrieve access token from Shopify.');
    }

    console.log('[shopifyController] Access Token acquired for shop:', cleanShopDomain, {
      scope: tokenResponse.data?.scope || null,
      hasRefreshToken: Boolean(refreshToken),
      expiresIn
    });

    // Step E: Save integration & sync products ONLY when linked to a verified Grow org_id
    if (targetOrgId) {
      const { data: existingInteg } = await supabase
        .from('integrations')
        .select('id, credentials')
        .eq('org_id', targetOrgId)
        .eq('platform', 'shopify')
        .maybeSingle();

      const mergedCredentials =
        existingInteg?.credentials && typeof existingInteg.credentials === 'object'
          ? { ...existingInteg.credentials }
          : {};

      if (refreshToken) {
        mergedCredentials.refresh_token = encryptToken(refreshToken);
      } else {
        delete mergedCredentials.refresh_token;
      }

      if (expiresIn) {
        mergedCredentials.token_expires_at = new Date(Date.now() + expiresIn * 1000).toISOString();
      } else {
        delete mergedCredentials.token_expires_at;
      }

      if (refreshTokenExpiresIn) {
        mergedCredentials.refresh_token_expires_at = new Date(
          Date.now() + refreshTokenExpiresIn * 1000
        ).toISOString();
      } else {
        delete mergedCredentials.refresh_token_expires_at;
      }

      const integrationPayload = {
        org_id: targetOrgId,
        platform: 'shopify',
        page_id: cleanShopDomain,
        access_token: encryptToken(accessToken),
        credentials: mergedCredentials,
        is_connected: true,
        status: 'connected',
        updated_at: new Date().toISOString()
      };

      const { error: integError } = existingInteg
        ? await supabase.from('integrations').update(integrationPayload).eq('id', existingInteg.id)
        : await supabase.from('integrations').insert(integrationPayload);

      if (integError) {
        console.error('[shopifyController] Supabase Integration Save Error:', integError.message);
           } else {
        await invalidateIntegrationCache(targetOrgId, existingInteg?.id || null, 'shopify', [
          cleanShopDomain,
        ]);
        console.log(`[shopifyController] Store connected: ${cleanShopDomain} -> Org: ${targetOrgId}`);
      }


      // Background product sync & embeddings
      (async () => {
        try {
          const productsRes = await axios.get(
            `https://${cleanShopDomain}/admin/api/${SHOPIFY_API_VERSION}/products.json?limit=250`,
            {
              headers: {
                'X-Shopify-Access-Token': accessToken,
                'Content-Type': 'application/json'
              },
              timeout: 15000
            }
          );

          const shopifyProducts = productsRes.data?.products || [];
          for (const sp of shopifyProducts) {
            const productData = {
              org_id: targetOrgId,
              name: sp.title,
              description: sp.body_html ? sp.body_html.replace(/<[^>]*>?/gm, '').trim() : '',
              price: Number(sp.variants?.[0]?.price) || 0,
              image_url: sp.images?.[0]?.src || null,
              stock_status: (sp.variants?.[0]?.inventory_quantity ?? 1) > 0 ? 'in_stock' : 'out_of_stock',
              shopify_product_id: String(sp.id)
            };

            const textToEmbed = buildProductEmbeddingText(productData);
            const embedding = await generateEmbedding(textToEmbed);

            const { error: prodErr } = await supabase.from('products').upsert(
              {
                ...productData,
                embedding: normalizeEmbedding(embedding)
              },
              { onConflict: 'org_id,shopify_product_id' }
            );
            if (prodErr) {
              console.error('[shopifyController] Product upsert error:', prodErr.message);
            }
          }

          await invalidateProductsCache(targetOrgId);
          console.log(`[shopifyController] Auto-sync completed for ${shopifyProducts.length} items`);

        } catch (syncErr) {
          console.error(
            '[shopifyController] Background product sync error:',
            syncErr.response?.status,
            JSON.stringify(syncErr.response?.data || syncErr.message)
          );
        }
      })();
    } else {
      console.warn(
        `[shopifyController] Direct Shopify install for ${cleanShopDomain} without Grow workspace link — skipping unlinked DB write.`
      );
    }

       // Step F: Register Webhooks for Real-Time Sync
    const webhookTopics = [
      'products/create',
      'products/update',
      'products/delete',
      'app_subscriptions/update',
      'app/uninstalled'
    ];

    const backendUrl = (process.env.BACKEND_URL || 'https://api.growcorebot.com').replace(/\/+$/, '');

    for (const topic of webhookTopics) {
      try {
        await axios.post(
          `https://${cleanShopDomain}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`,
          {
            webhook: {
              topic,
              address: `${backendUrl}/api/v1/shopify/webhook`,
              format: 'json'
            }
          },
          {
            headers: {
              'X-Shopify-Access-Token': accessToken,
              'Content-Type': 'application/json'
            },
            timeout: 10000
          }
        );
      } catch (webhookErr) {
        console.warn(`[shopifyController] Webhook ${topic} skipped:`, webhookErr.response?.data || webhookErr.message);
      }
    }

    const frontendUrl = (process.env.FRONTEND_URL || 'https://growcorebot.com').replace(/\/+$/, '');

    if (stateData.o) {
      return res.redirect(`${frontendUrl}/integrations?shopify=connected`);
    }

    return res.redirect(`${frontendUrl}/integrations?shop=${encodeURIComponent(cleanShopDomain)}&shopify=connected`);
  } catch (error) {
    console.error('[shopifyController] Callback Fatal Error:', error.message);
    return res.status(500).send('OAuth callback processing failed. Please close this window and try again.');
  }
};

// =========================================================================
// 3. STOREFRONT CHAT: Strict Normalized Exact-Domain Tenant Isolation
// =========================================================================
export const handleStorefrontChat = async (req, res) => {
  let conv = null;

  try {
    const {
      message,
      shop,
      image,
      audio,
      session_id,
      customer_name,
      conversationHistory = []
    } = req.body || {};

    const cleanMessage = typeof message === 'string' ? message.trim() : '';
    if (!cleanMessage && !image && !audio) {
      return res.status(400).json({ success: false, reply: 'Message content is required.' });
    }
    if (cleanMessage.length > 2000) {
      return res.status(400).json({ success: false, reply: 'Message is too long.' });
    }

    // Strict tenant resolution ONLY from normalized exact .myshopify.com domain
    // NEVER trust req.body.org_id, NO wildcard .like., NO limit(1) cross-tenant fallback
    const cleanShop = shopifyService.normalizeShopifyDomain(shop);
    if (!cleanShop) {
      return res.status(200).json({
        success: false,
        reply: 'This store has not configured the AI Assistant yet. Please connect your store from the Grow Dashboard.'
      });
    }

       const integ = await getIntegrationByChannel('shopify', [cleanShop]);

    if (!integ?.org_id || integ.is_connected === false || integ.status === 'disconnected') {
      console.warn(`[shopifyController] Unregistered or disconnected storefront shop: ${cleanShop}`);
      return res.status(200).json({
        success: false,
        reply: 'This store has not configured the AI Assistant yet. Please connect your store from the Grow Dashboard.'
      });
    }
    const targetOrgId = integ.org_id;

    // Unified Inbox Integration (Sync Visitor & Conversation with draft_order + draft_version state)
    const visitorId = String(session_id || req.ip || `shopify_guest_${Date.now()}`).slice(0, 128);
    const displayName = String(customer_name || `Shopify Visitor (${visitorId.slice(-4)})`).slice(0, 100);

    const { data: existingConv } = await supabase
      .from('conversations')
      .select('id, ai_active, draft_order, draft_version, customer_name')
      .eq('org_id', targetOrgId)
      .eq('customer_identifier', visitorId)
      .eq('channel', 'shopify')
      .maybeSingle();

    if (existingConv) {
      conv = existingConv;
    } else {
      const { data: newConv, error: convErr } = await supabase
        .from('conversations')
        .insert({
          org_id: targetOrgId,
          customer_name: displayName,
          customer_identifier: visitorId,
          channel: 'shopify',
          last_message: cleanMessage || 'Attachment',
          status: 'open',
          ai_active: true,
          message_count: 0,
          updated_at: new Date().toISOString()
        })
        .select('id, ai_active, draft_order, draft_version, customer_name')
        .single();


      if (convErr) {
        console.error('[shopifyController] Failed to create conversation:', convErr.message);
      }
      conv = newConv;
    }

    let effectiveMessage = cleanMessage;

    let savedCustomerMsg = null;
    if (conv?.id) {
      const { data: insertedMsg } = await supabase
        .from('messages')
        .insert({
          conversation_id: conv.id,
          org_id: targetOrgId,
          sender: 'customer',
          content: effectiveMessage || (audio ? '[Voice message]' : '[Image]'),
          image_url: image || null,
          created_at: new Date().toISOString()
        })
        .select('id')
        .single();
      savedCustomerMsg = insertedMsg || null;
    }

       const botConfig = await getBotConfigCached(targetOrgId);
    const botLanguage = botConfig?.bot_language || 'auto';

    if (audio && !effectiveMessage) {
      try {
        const transcribed = await transcribeAudioWithGroq(
          audio,
          botLanguage === 'auto' ? null : botLanguage
        );
        if (transcribed && transcribed.trim()) {
          effectiveMessage = transcribed.trim();
          if (savedCustomerMsg?.id) {
            await supabase
              .from('messages')
              .update({ content: effectiveMessage })
              .eq('id', savedCustomerMsg.id);
          }
        }
      } catch (audioErr) {
        console.warn('[shopifyController] Audio transcribe warning:', audioErr.message);
      }
    }

    if ((botConfig && botConfig.is_active === false) || (conv && conv.ai_active === false)) {
      return res.status(200).json({
        conversation_id: conv?.id || null,
        success: true,
        reply: null,
        handover: true,
        realtime_enabled: true
      });
    }

    const usage = await checkAndIncrementShopifyUsage(targetOrgId, {
      conversationId: conv?.id || null
    });
    if (!usage.allowed) {
      console.log(`[SHOPIFY AI BLOCKED] Org ${targetOrgId} skipped AI reply (${usage.reason})`);
      return res.status(200).json({
        conversation_id: conv?.id || null,
        success: true,
        reply: null,
        handover: true,
        realtime_enabled: true
      });
    }

    const products = await getStoreProductsCached(targetOrgId);


    let finalHistory = Array.isArray(conversationHistory) ? conversationHistory.slice(-8) : [];
    if (finalHistory.length === 0 && conv?.id) {
      let histQuery = supabase
        .from('messages')
        .select('sender, content')
        .eq('conversation_id', conv.id)
        .eq('org_id', targetOrgId);
      if (savedCustomerMsg?.id) {
        histQuery = histQuery.neq('id', savedCustomerMsg.id);
      }
      const { data: dbHistory } = await histQuery
        .order('created_at', { ascending: false })
        .limit(8);

      finalHistory = (dbHistory || []).reverse().map((m) => ({
        direction: m.sender === 'customer' ? 'incoming' : 'outgoing',
        message: m.content
      }));
    } else if (finalHistory.length > 0 && effectiveMessage) {
      const lastHist = finalHistory[finalHistory.length - 1];
      const isUserTurn =
        lastHist?.role === 'user' ||
        lastHist?.direction === 'incoming' ||
        lastHist?.sender === 'customer';
      const lastText = String(lastHist?.content || lastHist?.message || '').trim();
      if (isUserTurn && lastText === effectiveMessage) {
        finalHistory = finalHistory.slice(0, -1);
      }
    }

    // Load active agent state & modifiable pending order
    const rawConvDraft =
      conv?.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
        ? conv.draft_order
        : {};
    const lastOrderId =
      typeof (rawConvDraft.last_order_id || rawConvDraft._last_order_id) === 'string' &&
      String(rawConvDraft.last_order_id || rawConvDraft._last_order_id).trim()
        ? String(rawConvDraft.last_order_id || rawConvDraft._last_order_id).trim()
        : null;

    let activePendingOrder = null;
    if (lastOrderId) {
      const { data: pendingRow } = await supabase
        .from('orders')
        .select('*')
        .eq('org_id', targetOrgId)
        .eq('order_id', lastOrderId)
        .eq('status', 'pending')
        .maybeSingle();
      if (pendingRow) activePendingOrder = pendingRow;
    } else if (conv?.id) {
      const { data: convPendingRow, error: convPendingErr } = await supabase
        .from('orders')
        .select('*')
        .eq('org_id', targetOrgId)
        .eq('conversation_id', conv.id)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!convPendingErr && convPendingRow) activePendingOrder = convPendingRow;
    }

       let aiResponse = null;
    try {
      aiResponse = await handleCustomerMessage({
        customerMessage: effectiveMessage,
        orgId: targetOrgId,
        conversationId: conv?.id || null,
        platform: 'shopify',
        senderId: visitorId,
        customerName: conv?.customer_name || displayName,
        storeProducts: products || [],
        conversationHistory: finalHistory,
        imageUrl: image || null,
        draftOrder: rawConvDraft,
        activePendingOrder,
        botConfig: botConfig || null
      });
    } catch (aiErr) {
      console.error('[shopifyController] AI execution failed, refunding quota:', aiErr.message);
      await refundShopifyUsage(targetOrgId, {
        reason: 'ai_exception',
        conversationId: conv?.id || null
      });
      throw aiErr;
    }

    const aiFailedGracefully =
      !aiResponse ||
      aiResponse.error === true ||
      (typeof aiResponse === 'object' &&
        typeof aiResponse.reply === 'string' &&
        aiResponse.reply.includes('experiencing a temporary issue right now'));

    if (aiFailedGracefully) {
      await refundShopifyUsage(targetOrgId, {
        reason: 'ai_fallback_error',
        conversationId: conv?.id || null
      });
    }


       // Persist updated Stateful Hybrid Agent state with optimistic draft_version check
    if (conv?.id && aiResponse?.stateDirty && aiResponse.updatedState && typeof aiResponse.updatedState === 'object') {
      const expectedVersion = Number.isInteger(conv.draft_version)
        ? conv.draft_version
        : Number(rawConvDraft?._version) || 0;
      const nextVersion = expectedVersion + 1;
      const versionedState = { ...aiResponse.updatedState, _version: nextVersion };

      const { error: verErr } = await supabase
        .from('conversations')
        .update({
          draft_order: versionedState,
          draft_version: nextVersion,
          draft_updated_at: aiResponse.committedOrder ? null : new Date().toISOString()
        })
        .eq('id', conv.id)
        .eq('org_id', targetOrgId)
        .eq('draft_version', expectedVersion);

      if (verErr && verErr.message?.includes('draft_version')) {
        await supabase
          .from('conversations')
          .update({
            draft_order: versionedState,
            draft_updated_at: aiResponse.committedOrder ? null : new Date().toISOString()
          })
          .eq('id', conv.id)
          .eq('org_id', targetOrgId);
      }
    }

    // Sync newly committed storefront order to Shopify Admin (load full integration credentials from cache)
    if (aiResponse?.committedOrder?.action === 'created') {
      try {
        const committed = aiResponse.committedOrder;
        const fullInteg = await getIntegrationByIdCached(targetOrgId, integ.id);
        const validToken = fullInteg ? await shopifyService.getValidShopifyAccessToken(fullInteg) : null;
        if (validToken) {

          await shopifyService.createShopifyOrder(cleanShop, validToken, {
            customer_name: committed.customer_name,
            phone_number: committed.customer_phone,
            delivery_address: committed.address,
            product_title: committed.products,
            product_quantity: committed.quantity,
            items: committed.items,
            order_id: committed.order_id,
            delivery_charge: committed.delivery_fee,
            delivery_fee: committed.delivery_fee,
            subtotal: committed.subtotal,
            totalPrice: committed.grand_total,
            currency: committed.currency
          });
        }
      } catch (shopifySyncErr) {
        console.warn('[shopifyController] Storefront order Shopify sync warning:', shopifySyncErr.message);
      }
    }

    const replyText =
      typeof aiResponse === 'string'
        ? aiResponse
        : aiResponse?.reply || 'Hello! How can I assist you today?';

    const imagesToSend = Array.isArray(aiResponse?.imagesToSend)
      ? aiResponse.imagesToSend.filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 6)
      : [];
    const primaryImage = imagesToSend[0] || null;

    if (conv?.id && replyText) {
      await supabase.from('messages').insert({
        conversation_id: conv.id,
        org_id: targetOrgId,
        sender: 'bot',
        content: replyText,
        image_url: primaryImage,
        created_at: new Date().toISOString()
      });

      await supabase
        .from('conversations')
        .update({
          last_message: replyText,
          updated_at: new Date().toISOString()
        })
        .eq('id', conv.id)
        .eq('org_id', targetOrgId);
    }

    return res.status(200).json({
      success: true,
      reply: replyText,
      conversation_id: conv?.id || null,
      orderData: aiResponse?.committedOrder || null,
      committedOrder: aiResponse?.committedOrder || null,
      imageUrl: primaryImage,
      image_url: primaryImage,
        imageUrls: imagesToSend,
      handover: Boolean(aiResponse?.handover),
      realtime_enabled: Boolean(aiResponse?.handover)
    });

  } catch (error) {
    console.error('[shopifyController] handleStorefrontChat Fatal Error:', error.message);
    return res.status(200).json({
      success: false,
      reply: 'We are currently experiencing technical difficulties. Please try again in a moment.',
      conversation_id: conv?.id || null
    });
  }
};

// =========================================================================
// 4. SHOPIFY WEBHOOK RECEIVER (Products + Billing Lifecycle + Uninstall)
// =========================================================================
export const handleShopifyWebhook = async (req, res) => {
  const hmacHeader = req.headers['x-shopify-hmac-sha256'];
  const secret = process.env.SHOPIFY_API_SECRET || process.env.SHOPIFY_CLIENT_SECRET;

  if (!hmacHeader || typeof hmacHeader !== 'string' || !secret) {
    return res.status(401).send('Missing HMAC signature or secret');
  }

  if (!req.rawBody) {
    return res.status(401).send('Missing raw webhook body');
  }
  const rawBody = Buffer.from(req.rawBody);
  const generatedHash = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');

  const sigBuf = Buffer.from(hmacHeader, 'utf8');
  const expBuf = Buffer.from(generatedHash, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    console.warn('[Webhook] Shopify HMAC verification failed');
    return res.status(401).send('HMAC signature mismatch');
  }

  res.status(200).send('Webhook Verified & Received');

  try {
    const topic = String(req.headers['x-shopify-topic'] || '').trim().toLowerCase();
    const cleanShop = shopifyService.normalizeShopifyDomain(req.headers['x-shopify-shop-domain']);
    const payload = req.body;

    if (!cleanShop || !topic || !payload) return;

    const { data: integration } = await supabase
      .from('integrations')
      .select('id, org_id, status, is_connected, access_token, page_id, credentials')
      .eq('platform', 'shopify')
      .eq('page_id', cleanShop)
      .maybeSingle();

      const nowIso = new Date().toISOString();

    // 0. SHOPIFY MANDATORY GDPR COMPLIANCE WEBHOOKS
    if (topic === 'customers/data_request') {
      console.log(
        `[SHOPIFY GDPR] customers/data_request acknowledged for ${cleanShop} (org: ${integration?.org_id || 'none'})`
      );
      return;
    }

    if (topic === 'customers/redact') {
      if (!integration?.org_id) {
        console.log(`[SHOPIFY GDPR] customers/redact acknowledged for ${cleanShop} (no linked workspace)`);
        return;
      }

      const orgId = integration.org_id;
      const identifiers = [
        payload?.customer?.id ? String(payload.customer.id).trim() : null,
        payload?.customer?.email ? String(payload.customer.email).trim() : null,
        payload?.customer?.phone ? String(payload.customer.phone).trim() : null
      ].filter(Boolean);

      if (identifiers.length > 0) {
        const { data: matchedConvs } = await supabase
          .from('conversations')
          .select('id')
          .eq('org_id', orgId)
          .eq('channel', 'shopify')
          .in('customer_identifier', identifiers);

        if (matchedConvs && matchedConvs.length > 0) {
          const convIds = matchedConvs.map((c) => c.id);
          await supabase
            .from('messages')
            .delete()
            .eq('org_id', orgId)
            .in('conversation_id', convIds);

          await supabase
            .from('conversations')
            .update({
              customer_name: 'Redacted Customer',
              customer_identifier: `redacted_${Date.now()}`,
              draft_order: null,
              last_message: '[Redacted]',
              updated_at: nowIso
            })
            .eq('org_id', orgId)
            .in('id', convIds);
        }
      }

      console.log(`[SHOPIFY GDPR] customers/redact completed for ${cleanShop} (org: ${orgId})`);
      return;
    }

    if (topic === 'shop/redact') {
      if (!integration?.org_id) {
        console.log(`[SHOPIFY GDPR] shop/redact acknowledged for ${cleanShop} (already purged)`);
        return;
      }

      const orgId = integration.org_id;
await invalidateIntegrationCache(orgId, integration.id, 'shopify', [cleanShop]);
await invalidateProductsCache(orgId);

      // 1. Delete Shopify storefront messages & conversations only (preserves Meta channels)
      const { data: shopifyConvs } = await supabase
        .from('conversations')
        .select('id')
        .eq('org_id', orgId)
        .eq('channel', 'shopify');

      if (shopifyConvs && shopifyConvs.length > 0) {
        const convIds = shopifyConvs.map((c) => c.id);
        await supabase
          .from('messages')
          .delete()
          .eq('org_id', orgId)
          .in('conversation_id', convIds);

        await supabase
          .from('conversations')
          .delete()
          .eq('org_id', orgId)
          .in('id', convIds);
      }

      // 2. Delete synced Shopify products only (preserves manually added Meta catalog products)
      await supabase
        .from('products')
        .delete()
        .eq('org_id', orgId)
        .not('shopify_product_id', 'is', null);

      // 3. Clear active paid Shopify billing state only (preserves Meta subscription)
      const { data: billingRow } = await supabase
        .from('billing_accounts')
        .select('id, shopify_charge_id')
        .or(`org_id.eq.${orgId},workspace_id.eq.${orgId}`)
        .maybeSingle();

      if (billingRow?.shopify_charge_id) {
        await supabase
          .from('billing_accounts')
          .update({
            shopify_status: 'canceled',
            shopify_charge_id: null,
            shopify_renews_at: null,
            updated_at: nowIso
          })
          .eq('id', billingRow.id);
      }

      // 4. Purge Shopify integration record & credentials
      await supabase
        .from('integrations')
        .delete()
        .eq('id', integration.id);

      console.log(`[SHOPIFY GDPR] shop/redact completed for ${cleanShop} (org: ${orgId}) — Meta data preserved`);
      return;
    }

    if (!integration?.org_id) {
      return;
    }
    const orgId = integration.org_id;

    // A. APP UNINSTALLED: Disconnect integration & cancel active paid Shopify subscription

    if (topic === 'app/uninstalled') {
      await invalidateIntegrationCache(orgId, integration.id, 'shopify', [cleanShop]);
      const cleanedCreds =
        integration.credentials && typeof integration.credentials === 'object'
          ? { ...integration.credentials }
          : {};
      delete cleanedCreds.access_token;
      delete cleanedCreds.accessToken;
      delete cleanedCreds.refresh_token;
      delete cleanedCreds.token_expires_at;
      delete cleanedCreds.refresh_token_expires_at;

      await supabase
        .from('integrations')
        .update({
          status: 'disconnected',
          is_connected: false,
          access_token: null,
          credentials: cleanedCreds,
          updated_at: nowIso
        })
        .eq('id', integration.id);

      const { data: billingRow } = await supabase
        .from('billing_accounts')
        .select('id, shopify_plan, shopify_status, shopify_charge_id')
        .or(`org_id.eq.${orgId},workspace_id.eq.${orgId}`)
        .maybeSingle();

      // Only pause paid Shopify subscriptions (never lock out an unused one-time free trial on reinstall)
      if (
        billingRow?.shopify_charge_id &&
        ['active', 'past_due'].includes(String(billingRow.shopify_status || '').toLowerCase())
      ) {
        await supabase
          .from('billing_accounts')
          .update({
            shopify_status: 'canceled',
            shopify_renews_at: null,
            updated_at: nowIso
          })
          .eq('id', billingRow.id);
      }

      console.log(`[SHOPIFY WEBHOOK] App uninstalled for ${cleanShop} (org ${orgId})`);
      return;
    }

    // B. APP SUBSCRIPTION UPDATE: Sync CANCELLED / EXPIRED / FROZEN / ACTIVE status
    if (topic === 'app_subscriptions/update') {
      const subPayload = payload.app_subscription || payload;
      const rawGid = String(subPayload?.admin_graphql_api_id || subPayload?.id || '').trim();
      const extractedId = rawGid.includes('/') ? rawGid.split('/').pop() : rawGid;
      const incomingChargeId = /^\d+$/.test(extractedId) ? extractedId : null;
      const subStatus = String(subPayload?.status || '').trim().toUpperCase();

      if (!subStatus) return;

      const { data: existingBilling } = await supabase
        .from('billing_accounts')
        .select('id, shopify_plan, shopify_status, shopify_charge_id, shopify_messages_limit, shopify_renews_at')
        .or(`org_id.eq.${orgId},workspace_id.eq.${orgId}`)
        .maybeSingle();

      if (!existingBilling) return;

      const currentChargeId = existingBilling.shopify_charge_id
        ? String(existingBilling.shopify_charge_id).trim()
        : '';
      const currentStatus = String(existingBilling.shopify_status || '').toLowerCase();

      // STALE SUBSCRIPTION GUARD:
      // Mid-month renew/upgrade with APPLY_IMMEDIATELY cancels the previous charge.
      // Ignore delayed CANCELLED/EXPIRED/FROZEN/DECLINED events for that superseded charge ID.
      if (
        incomingChargeId &&
        currentChargeId &&
        currentChargeId !== incomingChargeId &&
        ['CANCELLED', 'EXPIRED', 'DECLINED', 'FROZEN'].includes(subStatus)
      ) {
        console.log(
          `[SHOPIFY WEBHOOK] Ignoring stale ${subStatus} for superseded charge ${incomingChargeId} (active is ${currentChargeId}).`
        );
        return;
      }

      if (subStatus === 'FROZEN') {
        await supabase
          .from('billing_accounts')
          .update({
            shopify_status: 'past_due',
            updated_at: nowIso
          })
          .eq('id', existingBilling.id);

        if (currentStatus !== 'past_due') {
          sendSubscriptionEventEmail({
            orgId,
            eventType: 'payment_failed',
            product: 'shopify',
            plan: existingBilling.shopify_plan || 'Grow Pro',
            limit: existingBilling.shopify_messages_limit || null
          }).catch((err) => console.warn('[SHOPIFY WEBHOOK EMAIL WARN]:', err.message));
        }
        console.log(`[SHOPIFY WEBHOOK] Subscription FROZEN -> past_due for org ${orgId}`);
        return;
      }

      if (subStatus === 'CANCELLED' || subStatus === 'EXPIRED') {
        const nextStatus = subStatus === 'EXPIRED' ? 'expired' : 'canceled';
        await supabase
          .from('billing_accounts')
          .update({
            shopify_status: nextStatus,
            shopify_renews_at: null,
            updated_at: nowIso
          })
          .eq('id', existingBilling.id);

        if (['active', 'past_due'].includes(currentStatus)) {
          sendSubscriptionEventEmail({
            orgId,
            eventType: 'canceled',
            product: 'shopify',
            plan: existingBilling.shopify_plan || 'Grow Pro',
            limit: existingBilling.shopify_messages_limit || null
          }).catch((err) => console.warn('[SHOPIFY WEBHOOK EMAIL WARN]:', err.message));
        }
        console.log(`[SHOPIFY WEBHOOK] Subscription ${subStatus} -> ${nextStatus} for org ${orgId}`);
        return;
      }

      if (subStatus === 'ACTIVE' && incomingChargeId) {
        // Verify authoritative details from Shopify GraphQL (handles closed-tab approvals & unfreeze)
        let verifiedSub = null;
        if (integration.is_connected !== false && integration.status !== 'disconnected') {
          try {
            const validToken = await shopifyService.getValidShopifyAccessToken(integration);
            verifiedSub = await shopifyService.verifyShopifySubscriptionCharge(
              cleanShop,
              validToken,
              incomingChargeId
            );
          } catch (verifyErr) {
            console.warn('[SHOPIFY WEBHOOK VERIFY WARN]:', verifyErr.message);
          }
        }

        const allowTestCharges = process.env.SHOPIFY_BILLING_TEST_MODE === 'true';
        if (verifiedSub && (verifiedSub.status !== 'ACTIVE' || (verifiedSub.test && !allowTestCharges))) {
          return;
        }

        const matchedPlan = resolveShopifyPlan(verifiedSub?.name || subPayload?.name);
        if (verifiedSub && matchedPlan && verifiedSub.amount < matchedPlan.price) {
          return;
        }

        const isNewCharge = incomingChargeId !== currentChargeId;
        const liveRenewsAt = verifiedSub?.currentPeriodEnd || existingBilling.shopify_renews_at || null;
        const storedMs = existingBilling.shopify_renews_at ? Date.parse(existingBilling.shopify_renews_at) : NaN;
        const liveMs = liveRenewsAt ? Date.parse(liveRenewsAt) : NaN;
        const isAdvancedPeriod = Number.isFinite(storedMs) && Number.isFinite(liveMs) && liveMs > storedMs + 60_000;

        const patch = {
          shopify_status: 'active',
          shopify_charge_id: incomingChargeId,
          ...(matchedPlan ? { shopify_plan: matchedPlan.name, shopify_messages_limit: matchedPlan.limit } : {}),
          ...(liveRenewsAt ? { shopify_renews_at: liveRenewsAt } : {}),
          updated_at: nowIso
        };

        if (isNewCharge || isAdvancedPeriod) {
          patch.shopify_messages_used = 0;
          patch.shopify_cycle_start = nowIso;
          patch.shopify_alert_80_sent_at = null;
          patch.shopify_alert_100_sent_at = null;
        }

        await supabase
          .from('billing_accounts')
          .update(patch)
          .eq('id', existingBilling.id);

        if (isNewCharge || isAdvancedPeriod) {
          sendSubscriptionEventEmail({
            orgId,
            eventType: isAdvancedPeriod && !isNewCharge ? 'renewed' : 'activated',
            product: 'shopify',
            plan: matchedPlan?.name || existingBilling.shopify_plan || 'Grow Pro',
            limit: matchedPlan?.limit || existingBilling.shopify_messages_limit || null,
            renewsAt: liveRenewsAt
          }).catch((err) => console.warn('[SHOPIFY WEBHOOK EMAIL WARN]:', err.message));
        }

        console.log(`[SHOPIFY WEBHOOK] Subscription ACTIVE synced for org ${orgId} (charge ${incomingChargeId})`);
        return;
      }

      return;
    }

    // C. PRODUCT SYNC WEBHOOKS (Only when store is connected)
    if (integration.is_connected === false || integration.status === 'disconnected') {
      return;
    }

    if (topic === 'products/create' || topic === 'products/update') {
      const productData = {
        org_id: orgId,
        name: payload.title,
        description: payload.body_html ? payload.body_html.replace(/<[^>]*>?/gm, '').trim() : '',
        price: Number(payload.variants?.[0]?.price) || 0,
        image_url: payload.images?.[0]?.src || null,
        stock_status: (payload.variants?.[0]?.inventory_quantity ?? 1) > 0 ? 'in_stock' : 'out_of_stock',
        shopify_product_id: String(payload.id)
      };

      const textToEmbed = buildProductEmbeddingText(productData);
      const embedding = await generateEmbedding(textToEmbed);

      const { error: prodErr } = await supabase.from('products').upsert(
        {
          ...productData,
          embedding: normalizeEmbedding(embedding)
        },
        { onConflict: 'org_id,shopify_product_id' }
      );
      if (prodErr) {
        console.error('[SHOPIFY WEBHOOK] Product upsert error:', prodErr.message);
      } else {
        console.log(`[SHOPIFY WEBHOOK] Product Auto-Synced: ${payload.title}`);
      }
    } else if (topic === 'products/delete') {
      await invalidateProductsCache(orgId);
      await supabase
        .from('products')
        .delete()
        .eq('org_id', orgId)
        .eq('shopify_product_id', String(payload.id));

      console.log(`[SHOPIFY WEBHOOK] Product Auto-Deleted: ${payload.id}`);
    }
  } catch (err) {
    console.error('[SHOPIFY WEBHOOK ERROR]:', err.message);
  }
};


// =========================================================================
// 5. SHOPIFY BILLING APPROVAL CALLBACK (Signed Redis State + Live Charge Verification)
// =========================================================================
export const handleShopifyBillingCallback = async (req, res) => {
  const frontendUrl = (process.env.FRONTEND_URL || 'https://growcorebot.com').replace(/\/+$/, '');

  try {
   const { charge_id, bs, billing_state } = req.query;
    const cleanChargeId = String(charge_id || '').trim();
    const cleanBs = typeof bs === 'string' ? bs.trim() : '';

    if (!/^\d+$/.test(cleanChargeId) || (!cleanBs && !billing_state)) {
      console.warn('[Shopify Billing Callback] Missing or invalid charge_id / billing state');
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    let stateData = null;
    if (cleanBs) {
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(cleanBs)) {
        console.warn('[Shopify Billing Callback] Malformed bs token');
        return res.redirect(`${frontendUrl}/settings?billing=failed`);
      }
      stateData = await loadBillingState(cleanBs);
    } else {
      stateData = verifyStateSignature(String(billing_state));
    }

    if (!stateData || stateData.t !== 'shopify_billing' || !stateData.exp || Date.now() > stateData.exp) {
      console.warn('[Shopify Billing Callback] Invalid or expired billing state');
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    const stateNonce = stateData.n || cleanBs;
    const stateRedisKey = `shopify:billing:used:${stateNonce}`;
    if (await isKeyConsumed(stateRedisKey)) {
      console.warn('[Shopify Billing Callback] Replayed billing state blocked');
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    const { o: workspaceId, planKey } = stateData;
    const planConfig = SHOPIFY_PLANS[planKey];
    if (!workspaceId || !planConfig) {
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

   // Fetch store's Shopify credentials from DB
    const { data: integration } = await supabase
      .from('integrations')
      .select('id, org_id, access_token, page_id, credentials')
      .eq('platform', 'shopify')
      .eq('org_id', workspaceId)
      .maybeSingle();

    const shopDomain = shopifyService.normalizeShopifyDomain(integration?.page_id);
    if (!shopDomain || (!integration?.access_token && !integration?.credentials?.access_token)) {
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    const validToken = await shopifyService.getValidShopifyAccessToken(integration);

    // Live verification against Shopify Admin GraphQL API
    const subscription = await shopifyService.verifyShopifySubscriptionCharge(
      shopDomain,
      validToken,
      cleanChargeId
    );

    const allowTestCharges = process.env.SHOPIFY_BILLING_TEST_MODE === 'true';
    const isTestChargeDisallowed = subscription?.test && !allowTestCharges;

    if (
      !subscription ||
      subscription.status !== 'ACTIVE' ||
      subscription.currencyCode !== 'USD' ||
      subscription.amount < planConfig.price ||
      isTestChargeDisallowed
    ) {
      console.warn('[Shopify Billing Callback] Charge verification failed:', {
        workspaceId,
        chargeId: cleanChargeId,
        status: subscription?.status,
        amount: subscription?.amount,
        expectedPrice: planConfig.price,
        test: subscription?.test
      });
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    // Atomically lock both billing_state nonce and charge_id in Redis to prevent replay
    const stateLocked = await consumeKeyOnce(
      stateRedisKey,
      Math.max(stateData.exp - Date.now(), 60_000)
    );
    const chargeLocked = await consumeKeyOnce(
      `shopify:billing:charge:${cleanChargeId}`,
      CHARGE_REPLAY_TTL_MS
    );

    if (!stateLocked || !chargeLocked) {
      console.warn('[Shopify Billing Callback] Duplicate charge/state replay blocked:', cleanChargeId);
      return res.redirect(`${frontendUrl}/settings?billing=failed`);
    }

    if (cleanBs) {
      await deleteBillingState(cleanBs);
    }
    // Upsert / Update billing_accounts safely (works even if row didn't exist yet)
    const { data: existingBilling } = await supabase
      .from('billing_accounts')
      .select('org_id')
      .eq('org_id', workspaceId)
      .maybeSingle();

     const nowIso = new Date().toISOString();
    const shopifyRenewsAt =
      subscription.currentPeriodEnd ||
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    let dbError;

    if (existingBilling) {
      const { error } = await supabase
        .from('billing_accounts')
        .update({
          shopify_plan: planConfig.name,
          shopify_status: 'active',
          shopify_charge_id: cleanChargeId,
          shopify_messages_limit: planConfig.limit,
          shopify_messages_used: 0,
          shopify_renews_at: shopifyRenewsAt,
          shopify_cycle_start: nowIso,
          shopify_alert_80_sent_at: null,
          shopify_alert_100_sent_at: null,
          updated_at: nowIso
        })
        .eq('org_id', workspaceId);
      dbError = error;
    } else {
      const { error } = await supabase.from('billing_accounts').insert({
        org_id: workspaceId,
        workspace_id: workspaceId,
        meta_plan: 'Grow Free',
        meta_status: 'active',
        meta_customers_limit: 10,
        meta_customers_used: 0,
        shopify_plan: planConfig.name,
        shopify_status: 'active',
        shopify_charge_id: cleanChargeId,
        shopify_messages_limit: planConfig.limit,
        shopify_messages_used: 0,
        shopify_renews_at: shopifyRenewsAt,
        shopify_cycle_start: nowIso,
        shopify_alert_80_sent_at: null,
        shopify_alert_100_sent_at: null,
        updated_at: nowIso
      });
      dbError = error;
    }

    if (dbError) {
      console.error('[Shopify Billing Callback] DB Update Error:', dbError.message);
      return res.redirect(`${frontendUrl}/settings?billing=error`);
    }

    // Fire-and-forget subscription confirmation email via Resend
    sendSubscriptionEventEmail({
      orgId: workspaceId,
      eventType: 'activated',
      product: 'shopify',
      plan: planConfig.name,
      limit: planConfig.limit,
      renewsAt: shopifyRenewsAt
    }).catch((err) => {
      console.warn('[Shopify Billing Email Warn]:', err.message);
    });


    console.log(`[Shopify Billing] Verified & upgraded org ${workspaceId} to ${planConfig.name}`);
    return res.redirect(`${frontendUrl}/settings?billing=success`);

  } catch (error) {
    console.error('[Shopify Billing Callback] Fatal Error:', error.message);
    return res.redirect(`${frontendUrl}/settings?billing=failed`);
  }
};

// =========================================================================
// 6. CREATE SHOPIFY RECURRING SUBSCRIPTION (Server-Side Pricing + Verified Org)
// =========================================================================
export const createShopifyBillingSubscription = async (req, res) => {
  try {
    // Strictly trust authMiddleware's verified req.orgId (NEVER x-workspace-id or req.user.id)
    const workspaceId = req.orgId || req.user?.org_id;
    if (!workspaceId) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized: Organization not found.'
      });
    }

    const { planName, plan } = req.body || {};
    const planConfig = resolveShopifyPlan(plan || planName);

    if (!planConfig) {
      return res.status(400).json({
        success: false,
        error: 'Invalid Shopify plan selected.'
      });
    }

   const { data: integration, error } = await supabase
      .from('integrations')
      .select('id, org_id, access_token, page_id, credentials')
      .eq('platform', 'shopify')
      .eq('org_id', workspaceId)
      .maybeSingle();

    if (error) {
      console.error('[Shopify Billing] DB Error:', error.message);
    }

    if (!integration) {
      return res.status(400).json({
        success: false,
        error: 'Shopify store is not connected to this workspace.'
      });
    }

    const shopDomain = shopifyService.normalizeShopifyDomain(integration.page_id);
    if (!shopDomain || (!integration.access_token && !integration.credentials?.access_token)) {
      return res.status(400).json({
        success: false,
        error: 'Shopify store credentials missing in database.'
      });
    }

   const validToken = await shopifyService.getValidShopifyAccessToken(integration);
    const returnUrl = await buildSignedBillingReturnUrl(workspaceId, planConfig);
    console.log('[Shopify Billing Debug] returnUrl:', {
      type: typeof returnUrl,
      length: returnUrl?.length,
      value: returnUrl
    });

    const confirmationUrl = await shopifyService.createShopifySubscription(
      shopDomain,
      validToken,
      planConfig.name,
      planConfig.price,
      returnUrl
    );

    return res.status(200).json({ success: true, confirmationUrl });
  } catch (error) {
    console.error(
      '[Shopify Billing Controller Error]:',
      error.response?.status,
      JSON.stringify(error.response?.data || error.message)
    );
    return res.status(500).json({
      success: false,
      error: 'Failed to create Shopify subscription.'
    });
  }
};