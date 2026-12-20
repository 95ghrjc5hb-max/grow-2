import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { encryptToken } from '../utils/tokenCrypto.js';
import { invalidateIntegrationCache } from '../services/cacheService.js';

const GRAPH_API_URL = 'https://graph.facebook.com/v20.0';
const ALLOWED_PLATFORMS = new Set(['messenger', 'facebook', 'instagram', 'whatsapp', 'shopify']);

// Helper: Trust authMiddleware's verified req.orgId first, fallback strictly to DB (never userId)
const resolveVerifiedOrgId = async (req) => {
  if (req.orgId) return req.orgId;
  if (req.user?.org_id) return req.user.org_id;

  const userId = req.user?.id || req.user?.userId || req.user?.sub;
  if (!userId) return null;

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
};

// 1. Get all integrations for the active organization
export const getIntegrations = async (req, res) => {
  try {
    const orgId = await resolveVerifiedOrgId(req);

    if (!orgId) {
      return res.status(200).json({
        success: true,
        data: [],
        integrations: []
      });
    }

    const { data: integrations, error } = await supabase
      .from('integrations')
      .select('*')
      .eq('org_id', orgId);

    if (error) throw error;

    // Never send raw or encrypted access_token/apiKey to frontend
    const safeIntegrations = (integrations || []).map(({ access_token, credentials, ...rest }) => {
     const safeCredentials = credentials ? { ...credentials } : {};
      delete safeCredentials.apiKey;
      delete safeCredentials.access_token;
      delete safeCredentials.accessToken;
      delete safeCredentials.refresh_token;
      delete safeCredentials.refreshToken;

      const connected = rest.status === 'connected' && rest.is_connected !== false;

      return {
        ...rest,
        is_connected: connected,
        credentials: safeCredentials
      };
    });

    return res.status(200).json({
      success: true,
      data: safeIntegrations,
      integrations: safeIntegrations
    });
  } catch (error) {
    console.error('[GET INTEGRATIONS ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to load integrations.'
    });
  }
};

// 2. 1-Click WhatsApp Embedded Signup OAuth Callback (Production Enterprise Grade)
export const connectWhatsAppOAuth = async (req, res) => {
  try {
    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization not found.' });
    }

    const { code } = req.body;
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing authorization code from Meta.' });
    }

    let userAccessToken = code.trim();

    // 1. Exchange authorization code via POST (keeps client_secret out of URL logs)
    if (!userAccessToken.startsWith('EAA')) {
      const tokenParams = new URLSearchParams();
      tokenParams.append('client_id', process.env.META_APP_ID);
      tokenParams.append('client_secret', process.env.META_APP_SECRET);
      tokenParams.append('code', userAccessToken);

      const tokenResponse = await axios.post(`${GRAPH_API_URL}/oauth/access_token`, tokenParams);
      userAccessToken = tokenResponse.data?.access_token;
    }

    if (!userAccessToken) {
      return res.status(400).json({ success: false, error: 'Failed to obtain WhatsApp access token.' });
    }

    // 2. Verify token & extract WABA ID (Debug Token)
    let wabaId = null;
    try {
      const debugResponse = await axios.get(`${GRAPH_API_URL}/debug_token`, {
        params: {
          input_token: userAccessToken,
          access_token: `${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`
        }
      });

      const debugData = debugResponse.data?.data;
      if (debugData && debugData.is_valid === false) {
        return res.status(401).json({ success: false, error: 'Invalid Meta access token.' });
      }

      const granularScopes = debugData?.granular_scopes || [];
      const wabaScope = granularScopes.find((s) => s.scope === 'whatsapp_business_management');
      wabaId = wabaScope?.target_ids?.[0] || null;
    } catch (dbgErr) {
      console.warn('[DEBUG TOKEN WARNING]:', dbgErr.response?.data || dbgErr.message);
    }

    // 3. Fetch Phone Number metadata under WABA
    let phoneData = null;
    if (wabaId) {
      try {
        const phoneRes = await axios.get(`${GRAPH_API_URL}/${wabaId}/phone_numbers`, {
          headers: { Authorization: `Bearer ${userAccessToken}` }
        });
        phoneData = phoneRes.data?.data?.[0] || null;
      } catch (phoneErr) {
        console.warn('[FETCH PHONE NUMBERS WARNING]:', phoneErr.response?.data || phoneErr.message);
      }
    }

    const phoneNumberId = phoneData?.id || wabaId;

    // 4. Auto-register Phone Number on Cloud API
    if (phoneData?.id) {
      try {
        await axios.post(
          `${GRAPH_API_URL}/${phoneData.id}/register`,
          {
            messaging_product: 'whatsapp',
            pin: process.env.WHATSAPP_REGISTER_PIN || '123456'
          },
          {
            headers: { Authorization: `Bearer ${userAccessToken}` }
          }
        );
        console.log(`[META ONBOARD SUCCESS] Phone ID ${phoneData.id} auto-registered & activated!`);
      } catch (regErr) {
        console.warn('[PHONE REGISTER WARNING]:', regErr.response?.data?.error?.message || regErr.message);
      }
    }

    // 5. Auto-subscribe WABA to Grow Webhook
    if (wabaId) {
      try {
        await axios.post(
          `${GRAPH_API_URL}/${wabaId}/subscribed_apps`,
          {},
          { headers: { Authorization: `Bearer ${userAccessToken}` } }
        );
        console.log(`[WABA AUTO-SUBSCRIBED]: WABA ${wabaId} subscribed!`);
      } catch (subErr) {
        console.warn('[WABA SUBSCRIBE WARNING]:', subErr.response?.data || subErr.message);
      }
    }

    // 6. Save encrypted credentials to Supabase
    const { error } = await supabase
      .from('integrations')
      .upsert(
        {
          org_id: orgId,
          platform: 'whatsapp',
          page_id: phoneNumberId,
          access_token: encryptToken(userAccessToken),
          status: 'connected',
          is_connected: true,
          credentials: {
            wabaId,
            phoneNumberId: phoneData?.id || null,
            displayPhoneNumber: phoneData?.display_phone_number || null
          },
          updated_at: new Date()
        },
        { onConflict: 'org_id, platform' }
      );

     if (error) throw error;
    await invalidateIntegrationCache(orgId, null, 'whatsapp', [phoneNumberId, phoneData?.id, wabaId]);

    return res.status(200).json({
      success: true,
      message: 'WhatsApp Business connected and activated successfully!',

      data: {
        platform: 'whatsapp',
        page_id: phoneNumberId,
        status: 'connected',
        is_connected: true,
        credentials: {
          wabaId,
          phoneNumberId: phoneData?.id || null,
          displayPhoneNumber: phoneData?.display_phone_number || null
        }
      }
    });
  } catch (error) {
    console.error('[WHATSAPP OAUTH ERROR]:', error.response?.data || error.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to connect WhatsApp Business account.'
    });
  }
};

// 3. Connect WhatsApp integration (Manual fallback)
export const connectWhatsApp = async (req, res) => {
  try {
    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization not found.' });
    }

    const { phoneNumber, phoneNumberId, businessAccountId, accessToken, apiKey } = req.body;
    const rawToken = accessToken || apiKey;

    if (!phoneNumberId && !phoneNumber) {
      return res.status(400).json({ success: false, error: 'Phone Number or Phone Number ID is required.' });
    }

    const encryptedToken = rawToken ? encryptToken(String(rawToken).trim()) : null;

    const { error } = await supabase
      .from('integrations')
      .upsert(
        {
          org_id: orgId,
          platform: 'whatsapp',
          page_id: phoneNumberId || phoneNumber,
          access_token: encryptedToken,
          status: 'connected',
          is_connected: true,
          credentials: {
            phoneNumber: phoneNumber || null,
            phoneNumberId: phoneNumberId || null,
            wabaId: businessAccountId || null
          },
          updated_at: new Date()
        },
        { onConflict: 'org_id, platform' }
      );

      if (error) throw error;
    await invalidateIntegrationCache(orgId, null, 'whatsapp', [
      phoneNumberId,
      phoneNumber,
      businessAccountId,
    ]);

    return res.status(200).json({
      success: true,
      message: 'WhatsApp connected successfully!',

      data: {
        platform: 'whatsapp',
        page_id: phoneNumberId || phoneNumber,
        status: 'connected',
        is_connected: true,
        credentials: {
          phoneNumber: phoneNumber || null,
          phoneNumberId: phoneNumberId || null,
          wabaId: businessAccountId || null
        }
      }
    });
  } catch (error) {
    console.error('[WHATSAPP CONNECT ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to connect WhatsApp.'
    });
  }
};

// 4. Disconnect integration (Hard delete strictly scoped to org_id + platform)
export const disconnectIntegration = async (req, res) => {
  try {
    const platform = String(req.params.platform || '').trim().toLowerCase();
    const orgId = await resolveVerifiedOrgId(req);

    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization not found.' });
    }
    if (!platform || !ALLOWED_PLATFORMS.has(platform)) {
      return res.status(400).json({ success: false, error: 'Invalid platform specified.' });
    }

      const { data: existingInteg } = await supabase
      .from('integrations')
      .select('id, page_id, credentials')
      .eq('org_id', orgId)
      .eq('platform', platform)
      .maybeSingle();

    const { error } = await supabase
      .from('integrations')
      .delete()
      .eq('org_id', orgId)
      .eq('platform', platform);

    if (error) throw error;

    if (existingInteg) {
      await invalidateIntegrationCache(orgId, existingInteg.id, platform, [
        existingInteg.page_id,
        existingInteg.credentials?.phoneNumberId,
        existingInteg.credentials?.phone_number_id,
        existingInteg.credentials?.wabaId,
        existingInteg.credentials?.ig_user_id,
        existingInteg.credentials?.shop_domain,
      ]);
    }


    return res.status(200).json({
      success: true,
      message: `${platform} integration disconnected and removed successfully.`
    });
  } catch (error) {
    console.error('[DISCONNECT INTEGRATION ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to disconnect integration.'
    });
  }
};