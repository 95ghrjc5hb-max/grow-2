import { supabase } from '../config/supabase.js';
import crypto from 'crypto';

export const authenticateToken = async (req, res, next) => {
  // 1. BYPASS: 【entity-Shopify¦canonical_name=Shopify】 callback e token thake na, tai auth chara jete dibo
  // includes na, exact path check - nahole hacker bypass korte parbe
  if (req.path && req.path.endsWith('/shopify/callback')) {
    return next();
  }

  // 2. Authentication
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token || token === 'undefined' || token === 'null') {
      return res.status(401).json({
        success: false,
        error: 'Authorization token missing.'
      });
    }

    const { data: { user }, error: authError } = await supabase.auth.getUser(token);

    if (authError || !user) {
      console.error('Token verification failed:', authError?.message);
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired session token.'
      });
    }

    // SECURITY FIX: NEVER trust user.user_metadata.org_id (user nije change korte pare)
    // Sudhu app_metadata (server-only) ba DB theke org nibo
    let activeOrgId = null;

    // STEP A: Jodi user workspace switch korte chay, tahole check kore nibo se oi org er member kina
    const requestedWorkspaceId = req.headers['x-workspace-id']
      ? String(req.headers['x-workspace-id']).trim()
      : null;

    if (requestedWorkspaceId && requestedWorkspaceId !== 'undefined' && requestedWorkspaceId !== 'null') {
      const { data: checkMember } = await supabase
        .from('organization_members')
        .select('org_id')
        .eq('user_id', user.id)
        .eq('org_id', requestedWorkspaceId)
        .maybeSingle();

      if (checkMember?.org_id) {
        activeOrgId = checkMember.org_id;
      }
    }

    // STEP B: Header e valid org na thakle app_metadata theke nao
    if (!activeOrgId) {
      activeOrgId = user.app_metadata?.org_id || null;
    }

    // STEP C: Tao na thakle organization_members theke prothom org nao
    if (!activeOrgId) {
      const { data: member } = await supabase
        .from('organization_members')
        .select('org_id')
        .eq('user_id', user.id)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

      activeOrgId = member?.org_id || null;
    }

    // STEP D: Tao na thakle profiles theke nao
    if (!activeOrgId) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('org_id')
        .eq('id', user.id)
        .maybeSingle();

      activeOrgId = profile?.org_id || null;
    }

    // Ager feature vange nai - full user + userId + org_id sob rakhlam
    req.user = {
      ...user,
      id: user.id,
      userId: user.id,
      email: user.email,
      org_id: activeOrgId
    };
    req.orgId = activeOrgId;
    req.org_id = activeOrgId;
    req.userId = user.id;

    return next();
  } catch (err) {
    console.error('Token Process Error:', err.message);
    return res.status(401).json({
      success: false,
      error: 'Malformed authentication token.'
    });
  }
};

export const verifyShopifyWebhook = (req, res, next) => {
  const hmacHeader = req.headers['x-shopify-hmac-sha256'];
  const secret = process.env.SHOPIFY_API_SECRET || process.env.SHOPIFY_CLIENT_SECRET;

  if (!hmacHeader || typeof hmacHeader !== 'string' || !secret) {
    return res.status(401).json({ success: false, error: 'Unauthorized webhook request' });
  }

  if (!req.rawBody) {
    return res.status(401).json({ success: false, error: 'Missing raw webhook body' });
  }
  const rawPayload = Buffer.from(req.rawBody);

  const generatedHash = crypto
    .createHmac('sha256', secret)
    .update(rawPayload)
    .digest('base64');

  const genBuf = Buffer.from(generatedHash, 'utf8');
  const hmacBuf = Buffer.from(hmacHeader, 'utf8');

  if (genBuf.length === hmacBuf.length && crypto.timingSafeEqual(genBuf, hmacBuf)) {
    return next();
  }

  return res.status(401).json({ success: false, error: 'HMAC verification failed' });
};