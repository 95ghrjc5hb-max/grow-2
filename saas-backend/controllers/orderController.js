import { supabase } from '../config/supabase.js';
import { sendOrderStatusNotification } from '../services/settingsService.js';

const PROTECTED_ORDER_FIELDS = new Set([
  'id',
  'org_id',
  'workspace_id',
  'user_id',
  'created_at'
]);

const getUserId = (req) => req.user?.id || req.user?.userId || req.user?.sub || null;

// Strictly resolve verified tenant org_id (NEVER trust req.headers['x-org-id'])
const resolveVerifiedOrgId = async (req) => {
  const verifiedFromMiddleware = req.orgId || req.workspaceId || req.user?.org_id;
  if (verifiedFromMiddleware && verifiedFromMiddleware !== 'undefined') {
    return verifiedFromMiddleware;
  }

  const userId = getUserId(req);
  if (!userId || userId === 'undefined') return null;

  try {
    const { data: member } = await supabase
      .from('organization_members')
      .select('org_id')
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle();

    if (member?.org_id) return member.org_id;

    const { data: profile } = await supabase
      .from('profiles')
      .select('org_id')
      .eq('id', userId)
      .maybeSingle();

    return profile?.org_id || null;
  } catch (err) {
    console.error('[ORG RESOLUTION ERROR]:', err.message);
    return null;
  }
};

// 1. Get all orders belonging strictly to the authenticated organization
export const getOrders = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized.' });
    }

    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(403).json({ success: false, error: 'No active organization found.' });
    }

    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return res.status(200).json({
      success: true,
      data: orders || []
    });
  } catch (error) {
    console.error('[ORDER FETCH ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to load orders.' });
  }
};

// 2. Update order status + dispatch Slack/Discord alert if enabled
export const updateOrderStatus = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized.' });
    }

    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(403).json({ success: false, error: 'No active organization found.' });
    }

    const { id } = req.params;
    const cleanStatus = typeof req.body?.status === 'string' ? req.body.status.trim() : '';

    if (!id || !cleanStatus || cleanStatus.length > 64) {
      return res.status(400).json({ success: false, error: 'Valid order ID and status are required.' });
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('orders')
      .select('id, status')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const { data, error } = await supabase
      .from('orders')
      .update({ status: cleanStatus, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('org_id', orgId)
      .select('*')
      .maybeSingle();

    if (error) throw error;

    if (String(existing.status || '').trim() !== cleanStatus) {
      sendOrderStatusNotification(orgId, {
        order: data,
        previousStatus: existing.status,
        newStatus: cleanStatus
      }).catch((err) => console.error('[ORDER STATUS NOTIFY ERROR]:', err.message));
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('[ORDER STATUS UPDATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update order status.' });
  }
};

// 3. Edit full order details + dispatch Slack/Discord alert if status changed
export const updateOrder = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized.' });
    }

    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(403).json({ success: false, error: 'No active organization found.' });
    }

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, error: 'Order ID is required.' });
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, error: 'Invalid update payload.' });
    }

    const updatePayload = {};
    for (const [key, value] of Object.entries(req.body)) {
      if (!PROTECTED_ORDER_FIELDS.has(key) && value !== undefined) {
        updatePayload[key] = value;
      }
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({ success: false, error: 'No editable fields provided.' });
    }

    const incomingStatus =
      typeof updatePayload.status === 'string' ? updatePayload.status.trim() : null;

    let previousStatus = null;
    if (incomingStatus) {
      const { data: existing, error: fetchErr } = await supabase
        .from('orders')
        .select('id, status')
        .eq('id', id)
        .eq('org_id', orgId)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Order not found.' });
      }
      previousStatus = existing.status;
      updatePayload.status = incomingStatus;
    }

    updatePayload.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('orders')
      .update(updatePayload)
      .eq('id', id)
      .eq('org_id', orgId)
      .select('*')
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    if (incomingStatus && String(previousStatus || '').trim() !== incomingStatus) {
      sendOrderStatusNotification(orgId, {
        order: data,
        previousStatus,
        newStatus: incomingStatus
      }).catch((err) => console.error('[ORDER UPDATE NOTIFY ERROR]:', err.message));
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('[ORDER UPDATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update order.' });
  }
};