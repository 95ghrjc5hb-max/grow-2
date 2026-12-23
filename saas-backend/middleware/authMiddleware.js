import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

    if (!token || token === 'undefined' || token === 'null') {
      return res.status(401).json({
        success: false,
        error: 'Authorization token missing.',
      });
    }

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      console.error('Token verification failed:', authError?.message);
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired session token.',
      });
    }

    const { data: memberships, error: memberError } = await supabase
      .from('organization_members')
      .select('org_id, status, role, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: true });

    if (memberError) {
      console.error('[AUTH] Failed to load organization memberships:', memberError.message);
      return res.status(503).json({
        success: false,
        error: 'Unable to verify workspace membership right now. Please retry.',
      });
    }

    const activeMemberships = (memberships || []).filter(
      (m) => m?.org_id && String(m.status || '').trim().toLowerCase() === 'active'
    );
    const membershipByOrg = new Map(activeMemberships.map((m) => [String(m.org_id), m]));

    let activeMembership = null;

    const rawWorkspaceHeader = req.headers['x-workspace-id'];
    const requestedWorkspaceId = rawWorkspaceHeader ? String(rawWorkspaceHeader).trim() : '';

    if (
      requestedWorkspaceId &&
      requestedWorkspaceId !== 'undefined' &&
      requestedWorkspaceId !== 'null'
    ) {
      if (!UUID_REGEX.test(requestedWorkspaceId) || !membershipByOrg.has(requestedWorkspaceId)) {
        return res.status(403).json({
          success: false,
          code: 'WORKSPACE_ACCESS_DENIED',
          error: 'Forbidden: You do not have active access to the requested workspace.',
        });
      }
      activeMembership = membershipByOrg.get(requestedWorkspaceId);
    }

    const metaOrgId = user.app_metadata?.org_id ? String(user.app_metadata.org_id).trim() : null;
    if (!activeMembership && metaOrgId && membershipByOrg.has(metaOrgId)) {
      activeMembership = membershipByOrg.get(metaOrgId);
    }

    if (!activeMembership && activeMemberships.length > 0) {
      activeMembership = activeMemberships[0];
    }

    const activeOrgId = activeMembership?.org_id || null;
    const activeRole = activeMembership?.role || null;

    req.user = {
      ...user,
      id: user.id,
      userId: user.id,
      email: user.email,
      org_id: activeOrgId,
      org_role: activeRole,
    };
    req.orgId = activeOrgId;
    req.org_id = activeOrgId;
    req.userId = user.id;
    req.orgRole = activeRole;

    return next();
  } catch (err) {
    console.error('Token Process Error:', err.message);
    return res.status(401).json({
      success: false,
      error: 'Malformed authentication token.',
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
