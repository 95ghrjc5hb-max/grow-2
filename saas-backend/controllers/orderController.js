import { supabase } from '../config/supabase.js';
import { sendOrderStatusNotification } from '../services/settingsService.js';

const PROTECTED_ORDER_FIELDS = new Set([
  'id',
  'org_id',
  'workspace_id',
  'user_id',
  'order_id',
  'created_at',
]);

const EDITABLE_ORDER_COLUMNS = new Set([
  'customer_name',
  'customer_phone',
  'address',
  'products',
  'items',
  'product_image',
  'quantity',
  'delivery_charge',
  'total_amount',
  'status',
  'custom_details',
]);

const ALLOWED_DELETE_ROLES = new Set(['owner', 'admin']);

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

// Resolve user's workspace role for RBAC (Owner/Admin hard-delete protection)
const resolveUserRole = async (userId, orgId) => {
  try {
    const { data: member, error: memberErr } = await supabase
      .from('organization_members')
      .select('role')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle();

    if (!memberErr && member?.role) {
      return String(member.role).trim().toLowerCase();
    }

    // Fallback for solo founder accounts without organization_members rows yet
    const { count, error: countErr } = await supabase
      .from('organization_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('org_id', orgId);

    if (!countErr && count === 0) {
      return 'owner';
    }

    return 'member';
  } catch (err) {
    console.error('[ROLE RESOLUTION ERROR]:', err.message);
    return 'member';
  }
};

// 1. Get all orders belonging strictly to the authenticated organization + Bot Config mirror metadata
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

    const [ordersResult, botConfigResult, userRole] = await Promise.all([
      supabase
        .from('orders')
        .select('*')
        .eq('org_id', orgId)
        .order('created_at', { ascending: false }),
      supabase
        .from('bot_configs')
        .select('order_capture_fields, currency_symbol')
        .eq('org_id', orgId)
        .limit(1)
        .maybeSingle(),
      resolveUserRole(userId, orgId),
    ]);

    if (ordersResult.error) throw ordersResult.error;

    const botConfig = botConfigResult.error ? null : botConfigResult.data;
    const orderCaptureFields = Array.isArray(botConfig?.order_capture_fields)
      ? botConfig.order_capture_fields
      : [];
    const currencySymbol = botConfig?.currency_symbol || '$';

    return res.status(200).json({
      success: true,
      data: ordersResult.data || [],
      meta: {
        order_capture_fields: orderCaptureFields,
        currency_symbol: currencySymbol,
        user_role: userRole,
        can_delete: ALLOWED_DELETE_ROLES.has(userRole),
      },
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
        newStatus: cleanStatus,
      }).catch((err) => console.error('[ORDER STATUS NOTIFY ERROR]:', err.message));
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('[ORDER STATUS UPDATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update order status.' });
  }
};

// 3. Edit full order details (core + safe custom_details merge) + dispatch Slack/Discord alert if status changed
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

    // Fetch existing order first for tenant verification, status diff, delivery fallback, and hidden custom_details preservation
    const { data: existing, error: fetchErr } = await supabase
      .from('orders')
      .select('id, status, custom_details, delivery_charge')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const updatePayload = {};
    for (const [key, value] of Object.entries(req.body)) {
      if (PROTECTED_ORDER_FIELDS.has(key) || !EDITABLE_ORDER_COLUMNS.has(key) || value === undefined) {
        continue;
      }

      if (key === 'quantity') {
        const parsedQty = parseInt(value, 10);
        if (!Number.isFinite(parsedQty) || parsedQty < 1) {
          return res.status(400).json({ success: false, error: 'Quantity must be a whole number of 1 or more.' });
        }
        updatePayload.quantity = parsedQty;
      } else if (key === 'delivery_charge') {
        const parsedFee = parseFloat(value);
        if (!Number.isFinite(parsedFee) || parsedFee < 0) {
          return res.status(400).json({ success: false, error: 'Delivery charge must be 0 or greater.' });
        }
        updatePayload.delivery_charge = parsedFee;
      } else if (key === 'total_amount') {
        const parsedTotal = parseFloat(value);
        if (!Number.isFinite(parsedTotal) || parsedTotal < 0) {
          return res.status(400).json({ success: false, error: 'Total amount must be 0 or greater.' });
        }
        updatePayload.total_amount = parsedTotal;
      } else if (key === 'status') {
        const cleanStatus = typeof value === 'string' ? value.trim() : '';
        if (!cleanStatus || cleanStatus.length > 64) {
          return res.status(400).json({ success: false, error: 'Invalid order status.' });
        }
        updatePayload.status = cleanStatus;
      } else if (key === 'custom_details') {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          return res.status(400).json({ success: false, error: 'custom_details must be an object.' });
        }
       // Preserve hidden custom fields stored in DB (handles both object and legacy stringified JSON)
        let existingCustomObj = {};
        if (typeof existing.custom_details === 'string') {
          try {
            const parsed = JSON.parse(existing.custom_details);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              existingCustomObj = parsed;
            }
          } catch {
            existingCustomObj = {};
          }
        } else if (
          existing.custom_details &&
          typeof existing.custom_details === 'object' &&
          !Array.isArray(existing.custom_details)
        ) {
          existingCustomObj = existing.custom_details;
        }
        const mergedCustomDetails = { ...existingCustomObj };

        for (const [customKey, customVal] of Object.entries(value)) {
          if (customVal === null || customVal === undefined || String(customVal).trim() === '') {
            delete mergedCustomDetails[customKey];
          } else {
            mergedCustomDetails[customKey] =
              typeof customVal === 'object' ? JSON.stringify(customVal) : String(customVal).trim();
          }
        }

        updatePayload.custom_details = mergedCustomDetails;
      } else if (key === 'items') {
        if (!Array.isArray(value) || value.length === 0) {
          return res.status(400).json({ success: false, error: 'Order must contain at least one item.' });
        }
        const normalizedItems = [];
        for (const rawItem of value) {
          if (!rawItem || typeof rawItem !== 'object') {
            return res.status(400).json({ success: false, error: 'Invalid item entry in items list.' });
          }
          const title = String(rawItem.product_title || rawItem.name || rawItem.title || '').trim();
          if (!title) {
            return res.status(400).json({ success: false, error: 'Every order item must have a product name.' });
          }
          const qty = parseInt(rawItem.quantity, 10);
          if (!Number.isFinite(qty) || qty < 1) {
            return res.status(400).json({ success: false, error: `Quantity for "${title}" must be 1 or more.` });
          }
          const unitPrice =
            rawItem.unit_price === '' || rawItem.unit_price === null || rawItem.unit_price === undefined
              ? 0
              : parseFloat(rawItem.unit_price);
          if (!Number.isFinite(unitPrice) || unitPrice < 0) {
            return res.status(400).json({ success: false, error: `Unit price for "${title}" must be 0 or greater.` });
          }
          const lineTotal = Math.round(unitPrice * qty * 100) / 100;
          const img =
            typeof rawItem.product_image === 'string' && rawItem.product_image.trim().startsWith('http')
              ? rawItem.product_image.trim()
              : null;

          normalizedItems.push({
            product_title: title,
            product_image: img,
            unit_price: unitPrice,
            quantity: qty,
            line_total: lineTotal,
          });
        }
        updatePayload.items = normalizedItems;
      } else if (key === 'product_image') {
        const trimmedImg = typeof value === 'string' ? value.trim() : '';
        updatePayload.product_image = trimmedImg.startsWith('http') ? trimmedImg : null;
      } else if (key === 'customer_phone' || key === 'address') {
        const trimmed = value === null ? '' : String(value).trim();
        updatePayload[key] = trimmed || null;
      } else {
        updatePayload[key] = value === null ? '' : String(value).trim();
      }
    }

    // Always recalculate summary fields & total_amount from items + delivery on the backend
    if (Array.isArray(updatePayload.items) && updatePayload.items.length > 0) {
      updatePayload.quantity = updatePayload.items.reduce((sum, it) => sum + it.quantity, 0);
      updatePayload.products =
        updatePayload.items.length === 1
          ? updatePayload.items[0].product_title
          : updatePayload.items.map((it) => `${it.quantity}x ${it.product_title}`).join(', ');
      updatePayload.product_image = updatePayload.items.find((it) => it.product_image)?.product_image || null;

      const computedSub = updatePayload.items.reduce((sum, it) => sum + (it.line_total || 0), 0);
      const effectiveDelivery =
        updatePayload.delivery_charge !== undefined
          ? updatePayload.delivery_charge
          : Number(existing.delivery_charge || 0);
      updatePayload.total_amount = Math.round((computedSub + effectiveDelivery) * 100) / 100;
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({ success: false, error: 'No editable fields provided.' });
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

    if (updatePayload.status && String(existing.status || '').trim() !== updatePayload.status) {
      sendOrderStatusNotification(orgId, {
        order: data,
        previousStatus: existing.status,
        newStatus: updatePayload.status,
      }).catch((err) => console.error('[ORDER UPDATE NOTIFY ERROR]:', err.message));
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('[ORDER UPDATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update order.' });
  }
};

// 4. Hard delete an order permanently (Owner / Admin only)
export const deleteOrder = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized.' });
    }

    const orgId = await resolveVerifiedOrgId(req);
    if (!orgId) {
      return res.status(403).json({ success: false, error: 'No active organization found.' });
    }

    const userRole = await resolveUserRole(userId, orgId);
    if (!ALLOWED_DELETE_ROLES.has(userRole)) {
      return res.status(403).json({
        success: false,
        error: 'Only workspace Owners and Admins can permanently delete orders.',
      });
    }

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, error: 'Order ID is required.' });
    }

    const { data, error } = await supabase
      .from('orders')
      .delete()
      .eq('id', id)
      .eq('org_id', orgId)
      .select('id, order_id')
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    return res.status(200).json({
      success: true,
      deletedId: data.id,
      order_id: data.order_id,
    });
  } catch (error) {
    console.error('[ORDER DELETE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to delete order.' });
  }
};