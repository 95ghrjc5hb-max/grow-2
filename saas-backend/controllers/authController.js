import crypto from 'node:crypto';
import supabase from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import { encryptToken } from '../utils/tokenCrypto.js';
import { invalidateIntegrationCache } from '../services/cacheService.js';

const ALLOWED_PLATFORMS = new Set(['messenger', 'facebook', 'instagram', 'whatsapp']);
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const FRONTEND_ORIGIN = (process.env.FRONTEND_URL || 'https://growcorebot.com').replace(/\/+$/, '');


class SafeUserError extends Error {
  constructor(message) {
    super(message);
    this.isSafeUserError = true;
  }
}

function getStateSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for OAuth state signing.');
  return secret;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function signOAuthState(platform, orgId) {
  const payload = Buffer.from(
    JSON.stringify({
      p: platform,
      o: orgId,
      exp: Date.now() + STATE_TTL_MS,
      n: crypto.randomBytes(8).toString('hex')
    }),
    'utf8'
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', getStateSecret())
    .update(payload)
    .digest('base64url');

  return `${payload}.${sig}`;
}

async function verifyOAuthState(stateToken) {

  if (!stateToken || typeof stateToken !== 'string') {
    throw new SafeUserError('Missing OAuth state token. Please try connecting again.');
  }

  const decoded = decodeURIComponent(stateToken).trim();
  const parts = decoded.split('.');
  if (parts.length !== 2) {
    throw new SafeUserError('Invalid OAuth state format. Please try connecting again.');
  }

  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getStateSecret())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new SafeUserError('Invalid OAuth session signature.');
  }

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new SafeUserError('Invalid OAuth session payload.');
  }

  if (!data.exp || Date.now() > data.exp) {
    throw new SafeUserError('OAuth session expired. Please close this window and try again.');
  }

  if (!data.o || !data.p || !ALLOWED_PLATFORMS.has(data.p)) {
    throw new SafeUserError('Invalid OAuth session payload.');
  }

  // Distributed Redis single-use enforcement (safe across restarts & multiple replicas)
  const nonceKey = `oauth:used:${crypto.createHash('sha256').update(decoded).digest('hex').slice(0, 32)}`;
  const ttlMs = Math.max(data.exp - Date.now(), 60_000);
  const consumed = await redisConnection.set(nonceKey, '1', 'PX', ttlMs, 'NX');
  if (consumed !== 'OK') {
    throw new SafeUserError('This OAuth session was already used. Please try connecting again.');
  }

  return { platform: data.p, orgId: data.o };
}


// Helper: Subscribe webhook with 1 automatic retry after 2 seconds
async function subscribeWebhookWithRetry(url, fetchOptions, label) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, fetchOptions);
      const data = await res.json().catch(() => ({}));

      if (res.ok && !data.error) {
        console.log(`[WEBHOOK SUBSCRIBED] ${label} (attempt ${attempt})`);
        return true;
      }

      const reason = data?.error?.message || `HTTP ${res.status}`;
      if (attempt === 1) {
        console.warn(`[WEBHOOK SUBSCRIBE RETRY] ${label} failed (${reason}). Retrying in 2s...`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } else {
        console.warn(`[WEBHOOK SUBSCRIBE WARNING] ${label} failed after retry (${reason}). Token still saved.`);
      }
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[WEBHOOK SUBSCRIBE RETRY] ${label} network error (${err.message}). Retrying in 2s...`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } else {
        console.warn(`[WEBHOOK SUBSCRIBE WARNING] ${label} failed after retry (${err.message}). Token still saved.`);
      }
    }
  }
  return false;
}

// 🔐 Authenticated endpoint: GET /api/auth/oauth-state?platform=messenger
export const generateOAuthState = async (req, res) => {
  try {
    const platform = String(req.query.platform || '').trim().toLowerCase();
    const orgId = req.orgId || req.user?.org_id;

    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization not found.' });
    }
    if (!ALLOWED_PLATFORMS.has(platform)) {
      return res.status(400).json({ success: false, error: 'Invalid platform specified.' });
    }

    const state = signOAuthState(platform, orgId);
    return res.status(200).json({ success: true, state });
  } catch (error) {
    console.error('[OAUTH STATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to initialize OAuth session.' });
  }
};

// 🔗 Handle Meta / Facebook Messenger OAuth Callback
export const handleMetaCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || !state) {
      return res.status(400).send('Missing OAuth code or state parameters.');
    }

        const { platform, orgId } = await verifyOAuthState(state);
    if (platform !== 'messenger' && platform !== 'facebook') {

      throw new SafeUserError('Invalid platform for Meta callback.');
    }

    const redirectUri = process.env.META_REDIRECT_URI || 'http://localhost:8080/api/auth/meta/callback';

    // 1. Secure POST token exchange (keeps client_secret out of URL logs)
    const tokenForm = new URLSearchParams();
    tokenForm.append('client_id', process.env.META_APP_ID);
    tokenForm.append('redirect_uri', redirectUri);
    tokenForm.append('client_secret', process.env.META_APP_SECRET);
    tokenForm.append('code', String(code));

    const tokenResponse = await fetch('https://graph.facebook.com/v20.0/oauth/access_token', {
      method: 'POST',
      body: tokenForm
    });
    const tokenData = await tokenResponse.json();

    if (tokenData.error || !tokenData.access_token) {
      console.error('[META TOKEN ERROR]:', tokenData.error?.message || 'No access token');
      throw new Error('Failed to retrieve access token from Meta Graph API');
    }

    // 2. Verify required Messenger permissions were granted
    const permsRes = await fetch(
      `https://graph.facebook.com/v20.0/me/permissions?access_token=${encodeURIComponent(tokenData.access_token)}`
    );
    const permsData = await permsRes.json();
    const grantedSet = new Set(
      (permsData?.data || [])
        .filter((p) => p.status === 'granted')
        .map((p) => p.permission)
    );

    const requiredPerms = ['pages_show_list', 'pages_messaging'];
    const missingPerms = requiredPerms.filter((p) => !grantedSet.has(p));

    if (missingPerms.length > 0) {
      console.warn('[META PERMISSION MISSING]:', missingPerms.join(', '));
      throw new SafeUserError(
        `Required permissions (${missingPerms.join(', ')}) were not granted. Please accept all permissions and try again.`
      );
    }

    // 3. Fetch Pages
    const pageResponse = await fetch(
      `https://graph.facebook.com/v20.0/me/accounts?fields=id,name,access_token,tasks&access_token=${encodeURIComponent(tokenData.access_token)}`
    );
    const pageData = await pageResponse.json();

    if (pageData.error) {
      console.error('[META PAGES ERROR]:', pageData.error.message);
      throw new Error('Failed to fetch Facebook Pages.');
    }

    if (!Array.isArray(pageData.data) || pageData.data.length === 0) {
      throw new SafeUserError('No Facebook Page was selected. Please select a Page and try again.');
    }

    const connectedPage = pageData.data[0];

    // 4. Auto-subscribe Page to webhook (with 1 automatic retry)
    const subscribeUrl = `https://graph.facebook.com/v20.0/${encodeURIComponent(connectedPage.id)}/subscribed_apps?access_token=${encodeURIComponent(connectedPage.access_token)}`;
    await subscribeWebhookWithRetry(
      subscribeUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscribed_fields: 'messages,messaging_postbacks' })
      },
      `Facebook Page ${connectedPage.id}`
    );

    // 5. Save encrypted Page token & Page ID
    const { error } = await supabase.from('integrations').upsert(
      {
        org_id: orgId,
        platform: platform,
        page_id: connectedPage.id,
        access_token: connectedPage.access_token ? encryptToken(connectedPage.access_token) : null,
        status: 'connected',
        is_connected: true,
        updated_at: new Date()
      },
      { onConflict: 'org_id, platform' }
    );

    if (error) throw error;

    await invalidateIntegrationCache(orgId, null, platform, [connectedPage.id]);

    res.setHeader(

      'Content-Security-Policy',
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline';"
    );

    const htmlResponse = `
    <!DOCTYPE html>
    <html>
      <head><title>Connected to Meta</title></head>
      <body style="display:flex;flex-direction:column;justify-content:center;align-items:center;height:100vh;background:#0f172a;color:#fff;font-family:sans-serif;margin:0;">
        <h2 style="color:#10b981;margin-bottom:8px;">&#10003; Connected Successfully!</h2>
        <p style="color:#94a3b8;font-size:14px;margin-bottom:20px;">Closing window automatically...</p>
        <button onclick="window.close()" style="background:#2563eb;color:#fff;border:none;padding:10px 22px;border-radius:8px;font-weight:600;cursor:pointer;">Close Window</button>
        <script>
          try {
            if (window.opener) {
              window.opener.postMessage({ status: "success", platform: ${JSON.stringify(platform)} }, ${JSON.stringify(FRONTEND_ORIGIN)});
            }
          } catch (e) {}
          setTimeout(function() { window.close(); }, 1000);
        </script>
      </body>
    </html>
    `;
    return res.status(200).send(htmlResponse);
  } catch (error) {
    console.error('[META CALLBACK ERROR]:', error.message);
    const displayMsg = error.isSafeUserError
      ? error.message
      : 'Authentication failed. Please close this window and try again.';

    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <body style="font-family:sans-serif;text-align:center;margin-top:50px;">
          <h2 style="color:red;">Authentication Failed!</h2>
          <p>${escapeHtml(displayMsg)}</p>
        </body>
      </html>
    `);
  }
};

// ==========================================
// Standalone Instagram Direct Callback (Enterprise Standard)
// ==========================================
export const handleInstagramCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    const cleanCode = String(code || '').replace(/#_.*$/, '').replace(/#$/, '');

    if (!cleanCode || !state) {
      return res.status(400).send('Missing OAuth code or state parameter from Instagram.');
    }

    const { platform, orgId } = await verifyOAuthState(state);
    if (platform !== 'instagram') {

      throw new SafeUserError('Invalid platform for Instagram callback.');
    }

    const igRedirectUri = process.env.INSTAGRAM_REDIRECT_URI || 'https://api.growcorebot.com/api/auth/instagram/callback';
    const igAppId = process.env.INSTAGRAM_APP_ID;
    const igAppSecret = process.env.INSTAGRAM_APP_SECRET;

    if (!igAppId || !igAppSecret) {
      throw new Error('Instagram app credentials are not configured on server.');
    }

    // 1. Exchange code for Short-Lived Access Token (POST)
    const formData = new URLSearchParams();
    formData.append('client_id', igAppId);
    formData.append('client_secret', igAppSecret);
    formData.append('grant_type', 'authorization_code');
    formData.append('redirect_uri', igRedirectUri);
    formData.append('code', cleanCode);

    const tokenRes = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      body: formData
    });
    const tokenData = await tokenRes.json();

    if (tokenData.error_type || !tokenData.access_token) {
      console.error('[INSTAGRAM TOKEN ERROR]:', tokenData.error_message || tokenData.error_type);
      throw new Error('Failed to exchange Instagram authorization code.');
    }

    const shortLivedToken = tokenData.access_token;
    const instagramUserId = String(tokenData.user_id);

    // 2. Exchange for 60-Day Long-Lived Instagram Token (GET required by Instagram Graph API)
    const longLivedRes = await fetch(
      `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(igAppSecret)}&access_token=${encodeURIComponent(shortLivedToken)}`
    );
    const longLivedData = await longLivedRes.json();
    const permanentToken = longLivedData.access_token || shortLivedToken;

    // 3. Auto-Subscribe Instagram Account to Webhooks (with 1 automatic retry)
    const subscribeUrl = `https://graph.instagram.com/v21.0/me/subscribed_apps?subscribed_fields=messages,messaging_postbacks&access_token=${encodeURIComponent(permanentToken)}`;
    await subscribeWebhookWithRetry(
      subscribeUrl,
      { method: 'POST' },
      `Instagram Account ${instagramUserId}`
    );

    // 4. Fetch Instagram Username & Dynamic Business Account ID
    let igUsername = 'Instagram User';
    let finalInstagramId = instagramUserId;
    try {
      const userRes = await fetch(
        `https://graph.instagram.com/v21.0/me?fields=id,username,user_id,account_type&access_token=${encodeURIComponent(permanentToken)}`
      );
      const userData = await userRes.json();
      if (userData.username) igUsername = userData.username;
      if (userData.user_id) finalInstagramId = String(userData.user_id);
      else if (userData.id) finalInstagramId = String(userData.id);
    } catch (e) {
      console.warn('[OAUTH WARNING] Could not fetch dynamic Instagram profile:', e.message);
    }

    // 5. Save encrypted Instagram token to Supabase
    const { error: upsertErr } = await supabase.from('integrations').upsert(
      {
        org_id: orgId,
        platform: 'instagram',
        page_id: finalInstagramId,
        access_token: permanentToken ? encryptToken(permanentToken) : null,
        status: 'connected',
        is_connected: true,
        updated_at: new Date()
      },
      { onConflict: 'org_id, platform' }
    );

    if (upsertErr) throw upsertErr;

    await invalidateIntegrationCache(orgId, null, 'instagram', [instagramUserId, finalInstagramId]);

    res.setHeader(

      'Content-Security-Policy',
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline';"
    );

    const htmlSuccess = `
      <!DOCTYPE html>
      <html>
      <head><title>Instagram Connected</title></head>
      <body style="font-family:sans-serif;text-align:center;padding-top:50px;">
        <h2 style="color:#10b981;">Instagram Connected Successfully!</h2>
        <p>Connected account: <b>@${escapeHtml(igUsername)}</b></p>
        <p>This window will close automatically...</p>
        <script>
          try {
            if (window.opener) {
              window.opener.postMessage({ status: "success", platform: "instagram" }, ${JSON.stringify(FRONTEND_ORIGIN)});
            }
          } catch (e) {}
          setTimeout(function() { window.close(); }, 1200);
        </script>
      </body>
      </html>
    `;
    return res.status(200).send(htmlSuccess);
  } catch (err) {
    console.error('[INSTAGRAM DIRECT AUTH ERROR]:', err.message);
    const displayMsg = err.isSafeUserError
      ? err.message
      : 'Instagram connection failed. Please close this window and try again.';

    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <body style="font-family:sans-serif;text-align:center;padding-top:50px;">
        <h2 style="color:#ef4444;">Instagram Connection Failed</h2>
        <p>${escapeHtml(displayMsg)}</p>
      </body>
      </html>
    `);
  }
};