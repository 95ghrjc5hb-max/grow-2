// saas-backend/services/agentTools.js
import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import { searchStoreProducts } from './ragService.js';

export const CORE_FIELD_IDS = new Set([
  'customer_name',
  'phone_number',
  'delivery_address',
  'product_quantity',
]);

const BASE_DEFAULT_FIELDS = [
  { id: 'customer_name', label: 'Customer Name', required: true },
  { id: 'phone_number', label: 'Phone Number', required: true },
  { id: 'delivery_address', label: 'Delivery Address', required: true },
  { id: 'product_quantity', label: 'Product Quantity', required: true },
];

// ─── 1. STATIC TOOL SCHEMAS (100% identical across all tenants for maximum Prompt Caching) ───
export const AGENT_TOOL_SCHEMAS = [
  {
    name: 'search_products',
    description:
      'Search the store product catalog by keyword, category, color, or product name. Call ONLY when the customer asks about products, prices, stock, or wants to add a new product not already in context. Do NOT call for greetings, confirmations, or removing items already in the cart.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Concise search query describing the product the customer wants.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of matching products to return (1 to 5, default 5).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'update_cart',
    description:
      'Create or modify the customer shopping cart, update checkout details, or prepare edits to an active pending order. The server automatically looks up real prices, calculates totals, and checks missing required fields. NEVER invent prices.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['create_new', 'update_pending'],
          description:
                    'Use "update_pending" ONLY when modifying an existing pending order from [PENDING_ORDER]. Use "create_new" for a new order.',
        },
      add_items: {
          type: 'array',
          description:
            'ONLY NEW products not already in the cart/pending order, or extra units the customer explicitly asked to add. NEVER re-list existing pending-order items here just to keep them (use remove_product_ids/remove_product_names for removals and set_quantities for quantity changes).',
          items: {
            type: 'object',
            properties: {
              product_id: {
                type: 'string',
                description: 'Exact product id from search_products, visual match, or suggested products.',
              },
              product_name: {
                type: 'string',
                description: 'Exact catalog product name (fallback if product_id is unavailable).',
              },
              quantity: {
                type: 'integer',
                description: 'Positive integer quantity to add (default 1).',
              },
              variant: {
                type: 'string',
                description: 'Optional size, color, or variant chosen by the customer.',
              },
            },
            required: ['quantity'],
          },
        },
        remove_product_ids: {
          type: 'array',
          description: 'List of product_ids to remove completely from the cart.',
          items: { type: 'string' },
        },
        remove_product_names: {
          type: 'array',
          description: 'List of product names to remove from the cart if product_id is not known.',
          items: { type: 'string' },
        },
        set_quantities: {
          type: 'array',
          description: 'Set exact new quantities for items already in the cart (0 removes the item).',
          items: {
            type: 'object',
            properties: {
              product_id: { type: 'string' },
              product_name: { type: 'string' },
              quantity: { type: 'integer' },
            },
            required: ['quantity'],
          },
        },
        customer_name: {
          type: 'string',
          description: 'Customer full name if provided.',
        },
        phone_number: {
          type: 'string',
          description: 'Customer phone number if provided.',
        },
       delivery_address: {
          type: 'string',
          description: 'Customer delivery address ONLY if provided (clean location/address text without request verbs).',
        },
        delivery_zone: {
          type: 'string',
          description: 'Matched delivery zone name from the store delivery rules, if determinable.',
        },
        custom_fields: {
          type: 'array',
          description: 'Custom checkout field values provided by the customer (save exact raw text verbatim).',
          items: {
            type: 'object',
            properties: {
              label: {
                type: 'string',
                description: 'Exact label of the custom field from store checkout settings.',
              },
              value: {
                type: 'string',
                description: 'Exact raw text provided by the customer.',
              },
            },
            required: ['label', 'value'],
          },
        },
       use_saved_profile: {
          type: 'boolean',
          description:
                   'Defaults to true for returning customers to auto-fill missing details from [VIP_PROFILE]. Set false ONLY if the customer explicitly says they do not want to reuse their previous details.',
        },
     clear_cart: {
          type: 'boolean',
          description: 'Set true ONLY to empty an unsubmitted draft cart (NEVER cancels an already placed order).',
        },
      },
      required: [],
    },
  },
  {
    name: 'commit_order',
    description:
      'Finalize and save the order (or apply updates to the active pending order) in the database. Call ONLY AFTER you have already shown the complete itemized Order Summary and the customer has explicitly confirmed it without making new item changes.',
    parameters: {
      type: 'object',
      properties: {
        confirm: {
          type: 'boolean',
          description: 'Must be true when the customer explicitly confirmed the latest order summary.',
        },
      },
      required: ['confirm'],
    },
  },
  {
    name: 'get_order_status',
    description:
      'Check live status of the customer existing orders (pending, confirmed, shipped, delivered, cancelled). Requires phone number verification (auto-verified on WhatsApp).',
    parameters: {
      type: 'object',
      properties: {
        phone_number: {
          type: 'string',
          description: 'Customer phone number used when placing the order.',
        },
        order_id: {
          type: 'string',
          description: 'Optional specific order ID (e.g., ORD-12) if mentioned by the customer.',
        },
      },
      required: [],
    },
  },
  {
    name: 'send_product_images',
    description:
      'Send verified product photos to the customer. Call ONLY when the customer explicitly asks to see photos, after a clear visual photo match, or to disambiguate 2-3 similar candidates. NEVER call during checkout, cart edits, or order confirmations.',
    parameters: {
      type: 'object',
      properties: {
        product_ids: {
          type: 'array',
          description: 'Exact product IDs from search_products or visual matches (1 to 3 IDs).',
          items: { type: 'string' },
        },
        mode: {
          type: 'string',
          enum: ['single', 'candidates'],
          description:
            'Use "single" to send one product gallery, or "candidates" to send 2-3 candidate cover photos for customer selection.',
        },
      },
      required: ['product_ids'],
    },
  },
  {
    name: 'escalate_to_human',
    description:
      'Alert the merchant human support team. Call IMMEDIATELY when the customer explicitly asks for a human/agent, demands a refund/dispute, or shows severe abuse/spam.',
  parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short factual summary of why human assistance is needed.',
        },
      },
      required: ['reason'],
    },
  },
];

// ─── 2. HELPERS (Tenant-safe, Deterministic Math, Zero Hardcoded Languages) ───

function cleanString(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') return null;
  return s;
}

function parsePositiveInt(val, fallback = 1) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const n = Math.floor(val);
    return n > 0 ? n : fallback;
  }
  const m = String(val ?? '').match(/\d+/);
  if (!m) return fallback;
  const n = parseInt(m[0], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseMoney(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const cleaned = String(val ?? '').replace(/[^0-9.-]/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function parseObjSafe(val) {
  if (!val) return {};
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof val === 'object' && !Array.isArray(val) ? val : {};
}

export function extractProductImageUrls(prod) {
  if (!prod) return [];
  const raw = prod.images || prod.image_url || '';
  if (Array.isArray(raw)) {
    return raw
      .map((u) => (typeof u === 'string' ? u : u?.src || u?.url || '').trim())
      .filter((u) => u.startsWith('http'));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        return JSON.parse(trimmed)
          .map((u) => String(u).trim())
          .filter((u) => u.startsWith('http'));
      } catch {
        return trimmed.startsWith('http') ? [trimmed] : [];
      }
    }
    return trimmed
      .split(',')
      .map((u) => u.trim())
      .filter((u) => u.startsWith('http'));
  }
  return [];
}

export function extractActiveFieldsConfig(botConfig) {
  const rawConfigFields =
    Array.isArray(botConfig?.order_capture_fields) && botConfig.order_capture_fields.length > 0
      ? botConfig.order_capture_fields
      : BASE_DEFAULT_FIELDS;

  const seen = new Set();
  const activeFields = [];
  for (const field of rawConfigFields) {
    if (!field || !field.id) continue;
    const cleanId = String(field.id).trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    activeFields.push({
      id: cleanId,
      label: String(field.label || cleanId).trim(),
      required: typeof field.required === 'boolean' ? field.required : true,
    });
  }

  return {
    activeFields,
    requiredFields: activeFields.filter((f) => f.required),
    optionalFields: activeFields.filter((f) => !f.required),
    customFields: activeFields.filter((f) => !CORE_FIELD_IDS.has(f.id)),
    enabledIds: seen,
  };
}

export function normalizeAgentState(rawDraft) {
  const obj = parseObjSafe(rawDraft);
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items = rawItems
    .map((it) => {
      const title = cleanString(it?.product_title || it?.name || it?.title);
      if (!title) return null;
      const qty = parsePositiveInt(it?.quantity ?? it?.product_quantity, 1);
      const unitPrice = Math.max(0, parseMoney(it?.unit_price ?? it?.price, 0));
      return {
        product_id: cleanString(it?.product_id) || null,
        product_title: title,
        product_image:
          typeof it?.product_image === 'string' && it.product_image.trim().startsWith('http')
            ? it.product_image.trim()
            : null,
        unit_price: unitPrice,
        quantity: qty,
        line_total: Math.round(unitPrice * qty * 100) / 100,
      };
    })
    .filter(Boolean);

  const rawStage = String(obj.stage || '').toUpperCase();
  let stage = ['IDLE', 'DISCOVERY', 'COLLECTING', 'AWAITING_CONFIRMATION'].includes(rawStage)
    ? rawStage
    : items.length > 0
      ? 'COLLECTING'
      : 'IDLE';

  if (items.length === 0 && (stage === 'COLLECTING' || stage === 'AWAITING_CONFIRMATION')) {
    stage = 'IDLE';
  }

  const suggested = Array.isArray(obj.last_suggested_products)
    ? obj.last_suggested_products
        .filter((p) => p && (p.id || p.name))
        .slice(0, 5)
        .map((p) => ({
          id: cleanString(p.id),
          name: cleanString(p.name),
          price: parseMoney(p.price, 0),
          in_stock: p.in_stock !== false,
        }))
    : [];

  return {
    stage,
    mode: obj.mode === 'update_pending' ? 'update_pending' : 'create_new',
    target_order_id: cleanString(obj.target_order_id),
    last_order_id: cleanString(obj.last_order_id || obj._last_order_id),
    last_suggested_products: suggested,
    items,
    customer_name: cleanString(obj.customer_name),
    phone_number: cleanString(obj.phone_number),
    delivery_address: cleanString(obj.delivery_address),
    delivery_zone: cleanString(obj.delivery_zone),
    delivery_fee: Math.max(0, parseMoney(obj.delivery_fee, 0)),
   subtotal: Math.round(items.reduce((s, it) => s + it.line_total, 0) * 100) / 100,
    grand_total: 0,
      custom_details: parseObjSafe(obj.custom_details),
    vip_profile_applied: Boolean(obj.vip_profile_applied),
    checkout_idempotency_key: cleanString(obj.checkout_idempotency_key),
  };
}


function resolveCatalogProduct(storeProducts, suggestedProducts, productId, productName) {
  const list = Array.isArray(storeProducts) ? storeProducts : [];
  if (list.length === 0) return null;

  // 1. Exact product_id lookup
  if (productId) {
    const byId = list.find((p) => String(p.id) === String(productId).trim());
    if (byId) return byId;
  }

  // 2. Exact name lookup
  if (productName) {
    const target = String(productName).toLowerCase().trim();
    const base = target.replace(/\s*\([^)]*\)\s*$/, '').trim();

    const exact = list.find((p) => {
      const pName = String(p?.name || p?.title || '').toLowerCase().trim();
      return pName && (pName === target || pName === base);
    });
    if (exact) return exact;

    // 3. Check recently suggested products first (prevents product hijacking)
    if (Array.isArray(suggestedProducts) && suggestedProducts.length > 0) {
      const sugMatch = suggestedProducts.find((s) => {
        const sName = String(s?.name || '').toLowerCase().trim();
        return sName && (sName === target || sName === base || sName.includes(base) || base.includes(sName));
      });
      if (sugMatch?.id) {
        const bySugId = list.find((p) => String(p.id) === String(sugMatch.id));
        if (bySugId) return bySugId;
      }
    }

    // 4. Unique partial match in catalog (never guesses if multiple match)
    if (base.length >= 2) {
      const partials = list.filter((p) => {
        const pName = String(p?.name || p?.title || '').toLowerCase().trim();
        return pName && (pName.includes(base) || base.includes(pName));
      });
      if (partials.length === 1) return partials[0];
    }
  }

  return null;
}

function resolveDeliveryRule(botConfig, explicitZone, deliveryAddress, savedZone = null) {
  const rules =
    Array.isArray(botConfig?.delivery_rules) && botConfig.delivery_rules.length > 0
      ? botConfig.delivery_rules
      : [{ zone: 'Standard Shipping', fee: 0 }];
const getRuleZone = (r) =>
    cleanString(r.zone || r.name || r.label || r.area || r.location || r.title) || 'Standard Shipping';
  const getRuleFee = (r) =>
    Math.max(0, parseMoney(r.fee ?? r.amount ?? r.charge ?? r.cost ?? r.price, 0));

  const normalizeRule = (r, matched = true) => ({
    zone: getRuleZone(r),
    fee: getRuleFee(r),
    matched,
  });

  if (rules.length === 1) {
    return normalizeRule(rules[0], true);
  }

  const matchZoneText = (txt) => {
    const lower = String(txt || '').toLowerCase().trim();
    if (!lower) return null;
    const exact = rules.find((r) => getRuleZone(r).toLowerCase() === lower);
    if (exact) return exact;
    return (
      rules.find((r) => {
        const z = getRuleZone(r).toLowerCase();
        return z && (z.includes(lower) || lower.includes(z));
      }) || null
    );
  };

  // 1. Explicit zone passed on this turn wins
  const byExplicit = matchZoneText(explicitZone);
  if (byExplicit) return normalizeRule(byExplicit, true);

  // 2. Match against customer's actual delivery address BEFORE any stale fallback zone
  const addrLower = String(deliveryAddress || '').toLowerCase().trim();
  if (addrLower) {
    const addrMatch = rules.find((r) => {
      const z = getRuleZone(r).toLowerCase();
      if (!z) return false;
      const tokens = z.split(/\s+/).filter((t) => t.length >= 3);
      return addrLower.includes(z) || tokens.some((t) => addrLower.includes(t));
    });
    if (addrMatch) return normalizeRule(addrMatch, true);
  }

  // 3. Previously matched zone if still valid
  const bySaved = matchZoneText(savedZone);
  if (bySaved) return normalizeRule(bySaved, true);

  // 4. Default estimate (matched=false so it won't lock out future address matching)
  const defaultRule =
    rules.find((r) => /standard|default|outside|other|all/i.test(getRuleZone(r))) ||
    rules[0];
  return normalizeRule(defaultRule, false);
}

function computeMissingRequiredLabels(state, fieldsConfig) {
  const missing = [];
  for (const field of fieldsConfig.requiredFields) {
    if (field.id === 'customer_name') {
      if (!cleanString(state.customer_name)) missing.push(field.label);
    } else if (field.id === 'phone_number') {
      if (!cleanString(state.phone_number)) missing.push(field.label);
    } else if (field.id === 'delivery_address') {
      if (!cleanString(state.delivery_address)) missing.push(field.label);
    } else if (field.id === 'product_quantity') {
      const totalQty = (state.items || []).reduce((s, it) => s + (it.quantity || 0), 0);
      if (totalQty < 1) missing.push(field.label);
    } else {
      const val =
        state.custom_details?.[field.id] ??
        state.custom_details?.[field.label] ??
        state.custom_details?.[field.label.toLowerCase()];
      if (!cleanString(val)) missing.push(field.label);
    }
  }
  return missing;
}

function recalculateStateTotalsAndStage(state, botConfig, fieldsConfig, explicitZone = null) {
  state.subtotal =
    Math.round((state.items || []).reduce((s, it) => s + (it.line_total || 0), 0) * 100) / 100;

  if (state.items.length === 0) {
    state.delivery_fee = 0;
    state.grand_total = 0;
    state.stage = state.last_suggested_products?.length > 0 ? 'DISCOVERY' : 'IDLE';
    return { missingRequiredLabels: computeMissingRequiredLabels(state, fieldsConfig) };
  }

  const matchedDelivery = resolveDeliveryRule(
    botConfig,
    explicitZone,
    state.delivery_address,
    state.delivery_zone
  );
  if (matchedDelivery.matched) {
    state.delivery_zone = matchedDelivery.zone;
  }
  state.delivery_fee = matchedDelivery.fee;
  state.grand_total = Math.round((state.subtotal + state.delivery_fee) * 100) / 100;

  const missingRequiredLabels = computeMissingRequiredLabels(state, fieldsConfig);
  state.stage = missingRequiredLabels.length === 0 ? 'AWAITING_CONFIRMATION' : 'COLLECTING';

  return { missingRequiredLabels };
}

function normalizeDigits(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function phonesMatch(phoneA, phoneB) {
  const a = normalizeDigits(phoneA);
  const b = normalizeDigits(phoneB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 9 && b.length >= 9) {
    return a.slice(-9) === b.slice(-9);
  }
  return false;
}

function fingerprintCartItems(items) {
  return (items || [])
    .map((it) => `${String(it.product_id || it.product_title).toLowerCase()}::${it.quantity}`)
    .sort()
    .join('|');
}

function isGenericPlaceholderName(name) {
  const s = String(name || '').trim().toLowerCase();
  return (
    !s ||
    s === 'valued customer' ||
    s === 'anonymous' ||
    s.startsWith('shopify visitor') ||
    s.startsWith('messenger user') ||
    s.startsWith('instagram user')
  );
}

/**
 * Safely loads a returning customer's saved checkout profile strictly inside the same tenant org_id.
 * Verified via private conversation_id, prior order tracker, or WhatsApp verified phone number.
 */
export async function loadReturningCustomerProfile({
  orgId,
  conversationId = null,
  platform = null,
  senderId = null,
  lastOrderId = null,
}) {
  if (!orgId) return null;

  try {
    let rows = [];

    if (conversationId) {
      const { data, error } = await supabase
        .from('orders')
        .select('order_id, customer_name, customer_phone, address, custom_details, status, created_at')
        .eq('org_id', orgId)
        .eq('conversation_id', conversationId)
        .neq('status', 'cancelled')
        .order('created_at', { ascending: false })
        .limit(5);
      if (!error && Array.isArray(data) && data.length > 0) {
        rows = data;
      }
    }

    if (rows.length === 0 && lastOrderId) {
      const { data } = await supabase
        .from('orders')
        .select('order_id, customer_name, customer_phone, address, custom_details, status, created_at')
        .eq('org_id', orgId)
        .eq('order_id', lastOrderId)
        .neq('status', 'cancelled')
        .limit(1);
      if (Array.isArray(data) && data.length > 0) {
        rows = data;
      }
    }

    if (rows.length === 0 && platform === 'whatsapp' && senderId) {
      const digits = normalizeDigits(senderId);
      if (digits.length >= 6) {
        const suffix = digits.length >= 9 ? digits.slice(-9) : digits;
        const { data } = await supabase
          .from('orders')
          .select('order_id, customer_name, customer_phone, address, custom_details, status, created_at')
          .eq('org_id', orgId)
          .ilike('customer_phone', `%${suffix}%`)
          .neq('status', 'cancelled')
          .order('created_at', { ascending: false })
          .limit(5);
        if (Array.isArray(data) && data.length > 0) {
          rows = data.filter((r) => phonesMatch(r.customer_phone, senderId));
        }
      }
    }

    if (rows.length === 0) return null;

    const latest = rows[0];
    const savedName = cleanString(latest.customer_name);
    const validName = savedName && !isGenericPlaceholderName(savedName) ? savedName : null;
    const validPhone = cleanString(latest.customer_phone);
    const validAddress = cleanString(latest.address);
    const validCustom = parseObjSafe(latest.custom_details);

    if (!validName && !validPhone && !validAddress && Object.keys(validCustom).length === 0) {
      return null;
    }

    return {
      customer_name: validName,
      phone_number: validPhone,
      delivery_address: validAddress,
      custom_details: validCustom,
      last_order_id: cleanString(latest.order_id),
      past_order_count: rows.length,
    };
  } catch (err) {
    console.warn('[agentTools] loadReturningCustomerProfile warning:', err.message);
    return null;
  }
}


// ─── 3. MAIN TOOL EXECUTOR ───

export async function executeAgentTool(toolName, args = {}, ctx) {
  const {
    orgId,
    conversationId,
    platform,
    senderId,
    customerName,
    botConfig,
    storeProducts,
    state,
    activePendingOrder,
    returningCustomerProfile = null,
    sandboxMode = false,
    sandboxOrders = [],
    turnTracker,
  } = ctx;

  const currency = botConfig?.currency_symbol || '$';
  const fieldsConfig = extractActiveFieldsConfig(botConfig);

  // ── TOOL 1: search_products ──
  if (toolName === 'search_products') {
    const query = cleanString(args.query);
    if (!query) {
      return { ok: false, error: 'EMPTY_QUERY', products: [] };
    }
    const limit = Math.min(Math.max(parsePositiveInt(args.limit, 5), 1), 5);

    let matches = await searchStoreProducts({
      orgId,
      query,
      matchCount: limit,
      minSimilarity: 0.42,
    });

   // Direct name + word-token fallback inside storeProducts if vector similarity missed
    if (matches.length === 0 && Array.isArray(storeProducts) && storeProducts.length > 0) {
      const qLower = query.toLowerCase();
      const qTokens = qLower.split(/[\s,._/-]+/).filter((t) => t.length >= 2);
      matches = storeProducts
        .filter((p) => {
          const pName = String(p?.name || p?.title || '').toLowerCase();
          if (!pName) return false;
          if (pName.includes(qLower) || qLower.includes(pName)) return true;
          return qTokens.length > 0 && qTokens.some((t) => pName.includes(t));
        })
        .slice(0, limit);
    }

    const isOutOfStock = (p) =>
      String(p?.stock_status || 'in_stock').trim().toLowerCase().replace(/\s+/g, '_') === 'out_of_stock';

    const compactProducts = matches.map((p) => {
      const urls = extractProductImageUrls(p);
      return {
        product_id: String(p.id),
        name: p.name || p.title || 'Item',
        price: parseMoney(p.price, 0),
        currency,
        in_stock: !isOutOfStock(p),
        has_image: urls.length > 0,
        details:
          p.description && p.description !== 'EMPTY'
            ? String(p.description).replace(/<[^>]*>?/gm, '').slice(0, 120)
            : '',
      };
    });

   if (compactProducts.length > 0) {
      state.last_suggested_products = compactProducts.slice(0, 5).map((p) => ({
        id: p.product_id,
        name: p.name,
        price: p.price,
        in_stock: p.in_stock,
      }));
      if (state.stage === 'IDLE') {
        state.stage = 'DISCOVERY';
      }
      turnTracker.stateDirty = true;
    }

    const allOutOfStock = compactProducts.length > 0 && compactProducts.every((p) => !p.in_stock);

    return {
      ok: true,
      count: compactProducts.length,
      products: compactProducts,
      note:
        compactProducts.length === 0
          ? 'No matching products found in store inventory. Do not invent or substitute unrelated products.'
          : allOutOfStock
            ? 'Matching product(s) found, but currently OUT OF STOCK (in_stock=false). Clearly tell the customer it is unavailable in their active language; do not ask for photos or add to cart.'
            : compactProducts.length > 1
              ? 'Multiple products matched. List their exact names, prices, and stock availability clearly in the customer active language and ask which one they want.'
                            : 'Single exact match found. Share its details/price/availability and immediately ask for the store REQUIRED fields to confirm the order (or if they want to add more items; do not ask "add to cart?").',

    };
  }

 // ── TOOL 2: update_cart ──
  if (toolName === 'update_cart') {
    const requestedMode = cleanString(args.mode);

    if (args.clear_cart === true) {
      if (requestedMode === 'update_pending' || state.mode === 'update_pending') {
        return {
          ok: false,
          error: 'CANNOT_CANCEL_PLACED_ORDER',
          message:
            'clear_cart only empties an unsubmitted draft cart and CANNOT cancel an already placed order. Inform the customer and offer human support to cancel their order.',
        };
      }
      if (state.items.length === 0) {
        return {
          ok: false,
          error: 'CART_ALREADY_EMPTY',
          message:
            'Draft cart is already empty. Already placed orders cannot be cancelled via clear_cart—offer human support if they want to cancel an existing order.',
        };
      }

      state.items = [];
      state.mode = 'create_new';
      state.target_order_id = null;
      state.stage = 'IDLE';
      state.subtotal = 0;
      state.delivery_fee = 0;
      state.grand_total = 0;
      turnTracker.stateDirty = true;
      return { ok: true, stage: 'IDLE', message: 'Draft cart cleared.' };
    }

    const prevFingerprint = fingerprintCartItems(state.items);
    const prevDetailsFp = `${state.customer_name || ''}|${state.phone_number || ''}|${state.delivery_address || ''}`;

    // Hydrate from activePendingOrder when switching into update_pending mode
    if (requestedMode === 'update_pending') {
      if (!activePendingOrder || activePendingOrder.status !== 'pending') {
        return {
          ok: false,
          error: 'NO_MODIFIABLE_PENDING_ORDER',
          message:
            'There is no active pending order that can be modified (it may already be confirmed/shipped or none exists).',
        };
      }

      if (state.mode !== 'update_pending' || state.items.length === 0) {
        state.mode = 'update_pending';
        state.target_order_id = activePendingOrder.order_id;

        const pendingItems = Array.isArray(activePendingOrder.items) ? activePendingOrder.items : [];
        if (pendingItems.length > 0) {
          state.items = pendingItems.map((it) => {
            const title = cleanString(it?.product_title || it?.name) || 'Item';
            const prod = resolveCatalogProduct(storeProducts, state.last_suggested_products, it?.product_id, title);
            const qty = parsePositiveInt(it?.quantity, 1);
            const unitPrice = prod
              ? parseMoney(prod.price, 0)
              : Math.max(0, parseMoney(it?.unit_price, 0));
            return {
              product_id: prod ? String(prod.id) : cleanString(it?.product_id),
              product_title: title,
              product_image: it?.product_image || extractProductImageUrls(prod)[0] || null,
              unit_price: unitPrice,
              quantity: qty,
              line_total: Math.round(unitPrice * qty * 100) / 100,
            };
          });
        }

        // Preserve all previously provided details from the pending order so customer is NEVER re-asked
        if (!state.customer_name && cleanString(activePendingOrder.customer_name)) {
          state.customer_name = cleanString(activePendingOrder.customer_name);
        }
        if (!state.phone_number && cleanString(activePendingOrder.customer_phone)) {
          state.phone_number = cleanString(activePendingOrder.customer_phone);
        }
        if (!state.delivery_address && cleanString(activePendingOrder.address)) {
          state.delivery_address = cleanString(activePendingOrder.address);
        }
        const pendingCustom = parseObjSafe(activePendingOrder.custom_details);
        state.custom_details = { ...pendingCustom, ...(state.custom_details || {}) };
      }
    } else if (requestedMode === 'create_new' && state.mode === 'update_pending') {
      // Starting a brand-new separate order
      state.mode = 'create_new';
      state.target_order_id = null;
      state.items = [];
    }

    const unresolvedProducts = [];
    const outOfStockProducts = [];

    // A. Remove items by product_id or product_name
    const removeIds = new Set(
      (Array.isArray(args.remove_product_ids) ? args.remove_product_ids : [])
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const removeNames = (Array.isArray(args.remove_product_names) ? args.remove_product_names : [])
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean);

    if (removeIds.size > 0 || removeNames.length > 0) {
      state.items = state.items.filter((it) => {
        const itId = String(it.product_id || '').toLowerCase();
        const itTitle = String(it.product_title || '').toLowerCase();
        const itBase = itTitle.replace(/\s*\([^)]*\)\s*$/, '').trim();
        if (itId && removeIds.has(itId)) return false;
        if (removeNames.some((rn) => itTitle === rn || itBase === rn || itTitle.includes(rn) || rn.includes(itBase))) {
          return false;
        }
        return true;
      });
    }

    // B. Add or merge items (strictly catalog-verified prices)
    if (Array.isArray(args.add_items)) {
      for (const reqItem of args.add_items) {
        if (!reqItem || typeof reqItem !== 'object') continue;
        const prod = resolveCatalogProduct(
          storeProducts,
          state.last_suggested_products,
          reqItem.product_id,
          reqItem.product_name
        );

        if (!prod) {
          unresolvedProducts.push(reqItem.product_name || reqItem.product_id || 'unknown');
          continue;
        }

if (String(prod.stock_status || 'in_stock').trim().toLowerCase().replace(/\s+/g, '_') === 'out_of_stock') {
          outOfStockProducts.push(prod.name || prod.title || 'Item');
          continue;
        }

        const variant = cleanString(reqItem.variant);
        const baseName = cleanString(prod.name || prod.title) || 'Item';
        const displayTitle =
          variant && !baseName.toLowerCase().includes(variant.toLowerCase())
            ? `${baseName} (${variant})`
            : baseName;
        const qty = parsePositiveInt(reqItem.quantity, 1);
        const unitPrice = Math.max(0, parseMoney(prod.price, 0));
        const prodImg = extractProductImageUrls(prod)[0] || null;

        const existingIdx = state.items.findIndex(
          (it) =>
            (it.product_id && String(it.product_id) === String(prod.id) && it.product_title.toLowerCase() === displayTitle.toLowerCase()) ||
            it.product_title.toLowerCase() === displayTitle.toLowerCase()
        );

        if (existingIdx >= 0) {
          const nextQty = state.items[existingIdx].quantity + qty;
          state.items[existingIdx] = {
            ...state.items[existingIdx],
            product_id: String(prod.id),
            unit_price: unitPrice,
            product_image: state.items[existingIdx].product_image || prodImg,
            quantity: nextQty,
            line_total: Math.round(unitPrice * nextQty * 100) / 100,
          };
        } else {
          state.items.push({
            product_id: String(prod.id),
            product_title: displayTitle,
            product_image: prodImg,
            unit_price: unitPrice,
            quantity: qty,
            line_total: Math.round(unitPrice * qty * 100) / 100,
          });
        }
      }
    }

    // C. Set exact quantities for existing items
    if (Array.isArray(args.set_quantities)) {
      for (const qItem of args.set_quantities) {
        if (!qItem || typeof qItem !== 'object') continue;
        const newQty = Number.parseInt(qItem.quantity, 10);
        if (!Number.isFinite(newQty)) continue;

        const targetId = String(qItem.product_id || '').trim().toLowerCase();
        const targetName = String(qItem.product_name || '').trim().toLowerCase();

        const idx = state.items.findIndex((it) => {
          const itId = String(it.product_id || '').toLowerCase();
          const itTitle = String(it.product_title || '').toLowerCase();
          return (
            (targetId && itId === targetId) ||
            (targetName && (itTitle === targetName || itTitle.includes(targetName)))
          );
        });

        if (idx >= 0) {
          if (newQty <= 0) {
            state.items.splice(idx, 1);
          } else {
            state.items[idx].quantity = newQty;
            state.items[idx].line_total = Math.round(state.items[idx].unit_price * newQty * 100) / 100;
          }
        }
      }
    }

    const isJunkPlaceholder = (val) =>
      /^(?:n\/a|na|none|unknown|not\s*provided|null|undefined|\?+|-+)$/i.test(String(val || '').trim());

    // D. Update customer checkout details (strictly respecting Bot Config enabled fields)
    if (
      fieldsConfig.enabledIds.has('customer_name') &&
      cleanString(args.customer_name) &&
      !isJunkPlaceholder(args.customer_name)
    ) {
      state.customer_name = cleanString(args.customer_name);
    }
    if (
      fieldsConfig.enabledIds.has('phone_number') &&
      cleanString(args.phone_number) &&
      !isJunkPlaceholder(args.phone_number)
    ) {
      state.phone_number = cleanString(args.phone_number);
    }
    if (
      fieldsConfig.enabledIds.has('delivery_address') &&
      cleanString(args.delivery_address) &&
      !isJunkPlaceholder(args.delivery_address)
    ) {
      state.delivery_address = cleanString(args.delivery_address);
    }
    if (cleanString(args.delivery_zone)) {
      state.delivery_zone = cleanString(args.delivery_zone);
    }

    // Map custom_fields by label OR id -> store under internal id, ignoring echoed labels/placeholders
    if (Array.isArray(args.custom_fields)) {
      for (const cf of args.custom_fields) {
        if (!cf || typeof cf !== 'object') continue;
        const rawLabel = cleanString(cf.label);
        const rawValue = cleanString(cf.value);
        if (!rawLabel || rawValue === null || isJunkPlaceholder(rawValue)) continue;

        const lowerLabel = rawLabel.toLowerCase();
        const matchedField = fieldsConfig.customFields.find(
          (f) => f.label.toLowerCase() === lowerLabel || f.id.toLowerCase() === lowerLabel
        );

        if (
          matchedField &&
          rawValue.toLowerCase() !== matchedField.label.toLowerCase() &&
          rawValue.toLowerCase() !== matchedField.id.toLowerCase()
        ) {
          state.custom_details[matchedField.id] = rawValue;
        }
      }
    }

    // D2. VIP 1-Tap Checkout Auto-Fill (fills ONLY empty enabled fields from returning customer's verified profile)
    let vipAutoFilled = false;
    const vipEnabled = botConfig?.vip_memory_enabled !== false;
    const shouldTryVip =
      vipEnabled &&
      state.mode === 'create_new' &&
      state.items.length > 0 &&
      Boolean(returningCustomerProfile) &&
      args.use_saved_profile !== false &&
      (!state.vip_profile_applied || args.use_saved_profile === true);

    if (shouldTryVip) {
      if (
        fieldsConfig.enabledIds.has('customer_name') &&
        !state.customer_name &&
        returningCustomerProfile.customer_name
      ) {
        state.customer_name = returningCustomerProfile.customer_name;
        vipAutoFilled = true;
      }
      if (
        fieldsConfig.enabledIds.has('phone_number') &&
        !state.phone_number &&
        returningCustomerProfile.phone_number
      ) {
        state.phone_number = returningCustomerProfile.phone_number;
        vipAutoFilled = true;
      }
      if (
        fieldsConfig.enabledIds.has('delivery_address') &&
        !state.delivery_address &&
        returningCustomerProfile.delivery_address
      ) {
        state.delivery_address = returningCustomerProfile.delivery_address;
        vipAutoFilled = true;
      }

      const vipCustom = parseObjSafe(returningCustomerProfile.custom_details);
      for (const cf of fieldsConfig.customFields) {
        const currentVal =
          state.custom_details?.[cf.id] ??
          state.custom_details?.[cf.label] ??
          state.custom_details?.[cf.label.toLowerCase()];
        if (!cleanString(currentVal)) {
          const savedVal =
            vipCustom?.[cf.id] ?? vipCustom?.[cf.label] ?? vipCustom?.[cf.label.toLowerCase()];
          if (cleanString(savedVal)) {
            state.custom_details[cf.id] = cleanString(savedVal);
            vipAutoFilled = true;
          }
        }
      }

      state.vip_profile_applied = true;
    }

    const prevGrandTotal = state.grand_total;
    const explicitZone = cleanString(args.delivery_zone);

    // E. Recalculate server-verified totals & stage
    const { missingRequiredLabels } = recalculateStateTotalsAndStage(
      state,
      botConfig,
      fieldsConfig,
      explicitZone
    );

  const nextFingerprint = fingerprintCartItems(state.items);
    const nextDetailsFp = `${state.customer_name || ''}|${state.phone_number || ''}|${state.delivery_address || ''}`;
    const totalChanged = Boolean(prevFingerprint) && prevGrandTotal > 0 && prevGrandTotal !== state.grand_total;
    const detailsChanged = Boolean(prevFingerprint) && prevDetailsFp !== nextDetailsFp;
     if (
      prevFingerprint !== nextFingerprint ||
      totalChanged ||
      detailsChanged ||
      requestedMode === 'update_pending'
    ) {
      // Lock commit_order for the remainder of this turn so customer MUST see and confirm the updated summary first
      turnTracker.cartMutatedThisTurn = true;
      // Rotate checkout idempotency key whenever cart/details change
      state.checkout_idempotency_key =
        state.stage === 'AWAITING_CONFIRMATION' ? crypto.randomUUID() : null;
    } else if (state.stage === 'AWAITING_CONFIRMATION' && !state.checkout_idempotency_key) {
      state.checkout_idempotency_key = crypto.randomUUID();
    } else if (state.stage !== 'AWAITING_CONFIRMATION') {
      state.checkout_idempotency_key = null;
    }
    turnTracker.stateDirty = true;


    const customDetailsForDisplay = {};
    for (const f of fieldsConfig.customFields) {
      const cfVal =
        state.custom_details?.[f.id] ??
        state.custom_details?.[f.label] ??
        state.custom_details?.[f.label.toLowerCase()];
      if (cleanString(cfVal)) {
        customDetailsForDisplay[f.label] = cleanString(cfVal);
      }
    }

    return {
      ok: true,
      stage: state.stage,
      mode: state.mode,
      target_order_id: state.target_order_id,
      vip_profile_autofilled: vipAutoFilled,
      items: state.items.map((it) => ({
        product_id: it.product_id,
        name: it.product_title,
        unit_price: it.unit_price,
        quantity: it.quantity,
        line_total: it.line_total,
      })),
      subtotal: state.subtotal,
      delivery_zone: state.delivery_zone,
      delivery_fee: state.delivery_fee,
      grand_total: state.grand_total,
      currency,
      saved_details: {
        ...(fieldsConfig.enabledIds.has('customer_name') ? { name: state.customer_name } : {}),
        ...(fieldsConfig.enabledIds.has('phone_number') ? { phone: state.phone_number } : {}),
        ...(fieldsConfig.enabledIds.has('delivery_address') ? { address: state.delivery_address } : {}),
        ...customDetailsForDisplay,
      },
      missing_required_fields: missingRequiredLabels,
      unresolved_products: unresolvedProducts,
      out_of_stock_products: outOfStockProducts,
      next_step:
        (outOfStockProducts.length > 0
          ? `Note: ${outOfStockProducts.join(', ')} is currently OUT OF STOCK and was NOT added — inform the customer clearly in their active language. `
          : '') +
        (state.items.length === 0
          ? 'Cart is empty. Ask which product the customer wants.'
          : missingRequiredLabels.length > 0
            ? `Ask customer politely ONLY for these missing details (using plain human words): ${missingRequiredLabels.join(', ')}.`
            : vipAutoFilled
              ? 'Returning VIP customer details were auto-loaded from their previous order! Present the complete itemized summary WITH their saved name/phone/address, Delivery Fee, and Grand Total, and invite them to reply YES to confirm in 1 tap (or let you know if any detail changed). Do NOT call commit_order yet.'
              : 'All details complete. Present the exact itemized summary above with Delivery Fee and Grand Total, and ask the customer to explicitly confirm (YES/Confirm). Do NOT call commit_order yet.'),
    };
  }

  // ── TOOL 3: commit_order (Hard Server-Enforced Safety Contract) ──
  if (toolName === 'commit_order') {
    if (args.confirm !== true) {
      return {
        ok: false,
        error: 'CONFIRMATION_REQUIRED',
        message: 'Ask the customer to explicitly confirm the order summary before calling commit_order.',
      };
    }

    if (!Array.isArray(state.items) || state.items.length === 0) {
      return {
        ok: false,
        error: 'EMPTY_CART',
        message: 'No active cart items to commit. Do not place an order.',
      };
    }

    if (turnTracker.initialStage !== 'AWAITING_CONFIRMATION' || state.stage !== 'AWAITING_CONFIRMATION') {
      return {
        ok: false,
        error: 'MUST_SHOW_SUMMARY_FIRST',
        message:
          'Order summary has not been confirmed on a prior turn yet. Present the full itemized summary and ask the customer to confirm first.',
      };
    }

    if (turnTracker.cartMutatedThisTurn) {
      return {
        ok: false,
        error: 'CART_JUST_CHANGED_CONFIRM_AGAIN',
        message:
          'Cart items were modified on this turn. Show the updated summary and wait for the customer to confirm it on the next message.',
      };
    }

    const { missingRequiredLabels } = recalculateStateTotalsAndStage(state, botConfig, fieldsConfig);
    if (missingRequiredLabels.length > 0) {
      return {
        ok: false,
        error: 'MISSING_FIELDS',
        missing_required_fields: missingRequiredLabels,
        message: `Cannot commit order yet. Ask customer for: ${missingRequiredLabels.join(', ')}.`,
      };
    }

   const isUpdatingPending = state.mode === 'update_pending' && Boolean(state.target_order_id);
    let livePendingRow = null;

    if (isUpdatingPending) {
      let freshOrder = null;
      if (sandboxMode) {
        freshOrder =
          (Array.isArray(sandboxOrders) ? sandboxOrders : []).find(
            (o) => o?.order_id === state.target_order_id
          ) || null;
      } else {
        const { data } = await supabase
          .from('orders')
          .select('*')
          .eq('org_id', orgId)
          .eq('order_id', state.target_order_id)
          .maybeSingle();
        freshOrder = data || null;
      }

      if (!freshOrder) {
        return {
          ok: false,
          error: 'ORDER_NOT_FOUND',
          message: 'Target pending order no longer exists. Ask if they want to place a new order instead.',
        };
      }

      if (freshOrder.status !== 'pending') {
        return {
          ok: false,
          error: 'ORDER_ALREADY_LOCKED',
          current_status: freshOrder.status,
          order_id: freshOrder.order_id,
          message: `Order ${freshOrder.order_id} is already "${freshOrder.status}" and can no longer be edited automatically. Inform the customer politely and offer to connect them to human support.`,
        };
      }

      livePendingRow = freshOrder;
    }

    const normalizedItems = state.items.map((it) => ({
      product_title: it.product_title,
      product_image: it.product_image || null,
      unit_price: it.unit_price,
      quantity: it.quantity,
      line_total: Math.round(it.unit_price * it.quantity * 100) / 100,
    }));

    const finalProductsSummary =
      normalizedItems.length === 1
        ? normalizedItems[0].product_title
        : normalizedItems.map((it) => `${it.quantity}x ${it.product_title}`).join(', ');
    const totalQuantity = normalizedItems.reduce((s, it) => s + it.quantity, 0);
    const primaryImage = normalizedItems.find((it) => it.product_image)?.product_image || null;

    const finalCustomerName =
      cleanString(state.customer_name) ||
      (isUpdatingPending ? cleanString(livePendingRow?.customer_name) : null) ||
      cleanString(customerName) ||
      'Valued Customer';
    const finalPhone =
      cleanString(state.phone_number) ||
      (isUpdatingPending ? cleanString(livePendingRow?.customer_phone) : null) ||
      (platform === 'whatsapp' ? senderId : null);
    const finalAddress =
      cleanString(state.delivery_address) ||
      (isUpdatingPending ? cleanString(livePendingRow?.address) : null) ||
      null;

    const mergedCustomDetails = {
      ...(isUpdatingPending ? parseObjSafe(livePendingRow?.custom_details) : {}),
      ...parseObjSafe(state.custom_details),
    };

      if (isUpdatingPending && livePendingRow) {
      if (!sandboxMode) {
        const { data: updatedRow, error: updateErr } = await supabase
          .from('orders')
          .update({
            customer_name: finalCustomerName,
            customer_phone: finalPhone,
            address: finalAddress,
            products: finalProductsSummary,
            items: normalizedItems,
            product_image: primaryImage,
            quantity: totalQuantity,
            delivery_charge: state.delivery_fee,
            total_amount: state.grand_total,
            custom_details: mergedCustomDetails,
            updated_at: new Date().toISOString(),
          })
          .eq('id', livePendingRow.id)
          .eq('org_id', orgId)
          .eq('status', 'pending')
          .select('id')
          .maybeSingle();

        if (updateErr) {
          console.error('[agentTools] Pending order update error:', updateErr.message);
          return { ok: false, error: 'DB_UPDATE_FAILED', message: 'Temporary database error while updating order.' };
        }

        if (!updatedRow) {
          return {
            ok: false,
            error: 'ORDER_ALREADY_LOCKED',
            order_id: livePendingRow.order_id,
            message: `Order ${livePendingRow.order_id} was just confirmed or updated and can no longer be edited automatically. Offer human support instead.`,
          };
        }
      }


      const committedReceipt = {
        action: 'updated',
        sandbox: Boolean(sandboxMode),
        order_id: livePendingRow.order_id,
        customer_name: finalCustomerName,
        customer_phone: finalPhone,
        address: finalAddress,
        items: normalizedItems,
        products: finalProductsSummary,
        quantity: totalQuantity,
        subtotal: state.subtotal,
        delivery_fee: state.delivery_fee,
        grand_total: state.grand_total,
        custom_details: mergedCustomDetails,
        currency,
      };

      // Reset cart to IDLE while retaining last_order_id tracker
      resetStateAfterCommit(state, livePendingRow.order_id);
      turnTracker.stateDirty = true;
      turnTracker.committedOrder = committedReceipt;

      return {
        ok: true,
        ...committedReceipt,
        instruction:
          'Write a self-contained confirmation message directly in your reply including the order_id, every item with quantity and price, delivery fee, and grand total. NEVER say "details below" without writing them.',
      };
    }

    // Sandbox Mode: simulate order locally (zero DB insert, never consumes next_org_order_id)
    if (sandboxMode) {
      const generatedOrderId = `TEST-ORD-${(Array.isArray(sandboxOrders) ? sandboxOrders.length : 0) + 1}`;
      const committedReceipt = {
        action: 'created',
        sandbox: true,
        order_id: generatedOrderId,
        customer_name: finalCustomerName,
        customer_phone: finalPhone,
        address: finalAddress,
        items: normalizedItems,
        products: finalProductsSummary,
        quantity: totalQuantity,
        subtotal: state.subtotal,
        delivery_fee: state.delivery_fee,
        grand_total: state.grand_total,
        custom_details: mergedCustomDetails,
        currency,
      };

      resetStateAfterCommit(state, generatedOrderId);
      turnTracker.stateDirty = true;
      turnTracker.committedOrder = committedReceipt;

      return {
        ok: true,
        ...committedReceipt,
        instruction:
          'Write a self-contained confirmation message directly in your reply including the order_id, every item with quantity and price, delivery fee, and grand total. NEVER say "details below" without writing them.',
      };
    }

       // Create brand-new order with Redis + Postgres idempotency guard
    const idempotencyKey =
      state.checkout_idempotency_key ||
      crypto
        .createHash('sha256')
        .update(
          `${orgId}:${conversationId || senderId || ''}:${fingerprintCartItems(state.items)}:${state.grand_total}:${Math.floor(Date.now() / 300000)}`
        )
        .digest('hex')
        .slice(0, 48);

    const idemRedisKey = `order:idem:{${orgId}}:${idempotencyKey}`;
    let acquiredIdemLock = true;
    try {
      const lockRes = await redisConnection.set(idemRedisKey, 'pending', 'EX', 600, 'NX');
      if (lockRes !== 'OK') {
        acquiredIdemLock = false;
      }
    } catch {}

    if (!acquiredIdemLock) {
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('*')
        .eq('org_id', orgId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();

      if (existingOrder) {
        const existingReceipt = {
          action: 'created',
          deduplicated: true,
          order_id: existingOrder.order_id,
          customer_name: existingOrder.customer_name,
          customer_phone: existingOrder.customer_phone,
          address: existingOrder.address,
          items: Array.isArray(existingOrder.items) ? existingOrder.items : normalizedItems,
          products: existingOrder.products || finalProductsSummary,
          quantity: existingOrder.quantity || totalQuantity,
          subtotal: state.subtotal,
          delivery_fee: existingOrder.delivery_charge ?? state.delivery_fee,
          grand_total: existingOrder.total_amount ?? state.grand_total,
          custom_details: parseObjSafe(existingOrder.custom_details),
          currency,
        };
        resetStateAfterCommit(state, existingOrder.order_id);
        turnTracker.stateDirty = true;
        return {
          ok: true,
          ...existingReceipt,
          instruction:
            'This order was already recorded. Write a clear confirmation with the existing order_id, items, delivery fee, and grand total.',
        };
      }
    }

    let generatedOrderId = null;
    try {
      const { data: seqOrderId, error: seqErr } = await supabase.rpc('next_org_order_id', {
        p_org_id: orgId,
      });
      if (!seqErr && seqOrderId) {
        generatedOrderId = String(seqOrderId);
      }
    } catch (rpcErr) {
      console.error('[agentTools] next_org_order_id error:', rpcErr.message);
    }
    if (!generatedOrderId) {
      generatedOrderId = `ORD-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }

    const insertRow = {
      org_id: orgId,
      order_id: generatedOrderId,
      conversation_id: conversationId || null,
      idempotency_key: idempotencyKey,
      customer_name: finalCustomerName,
      customer_phone: finalPhone,
      address: finalAddress,
      products: finalProductsSummary,
      items: normalizedItems,
      product_image: primaryImage,
      quantity: totalQuantity,
      delivery_charge: state.delivery_fee,
      total_amount: state.grand_total,
      channel: platform,
      status: 'pending',
      custom_details: mergedCustomDetails,
    };

    let { error: insertErr } = await supabase.from('orders').insert([insertRow]);

    // Safe fallback if optional columns haven't been migrated yet
    if (insertErr && (insertErr.message?.includes('conversation_id') || insertErr.message?.includes('idempotency_key'))) {
      const fallbackRow = { ...insertRow };
      if (insertErr.message.includes('conversation_id')) delete fallbackRow.conversation_id;
      if (insertErr.message.includes('idempotency_key')) delete fallbackRow.idempotency_key;
      ({ error: insertErr } = await supabase.from('orders').insert([fallbackRow]));
    }

    // DB unique constraint caught a concurrent duplicate commit
    if (insertErr && insertErr.code === '23505') {
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('*')
        .eq('org_id', orgId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();

      if (existingOrder) {
        const existingReceipt = {
          action: 'created',
          deduplicated: true,
          order_id: existingOrder.order_id,
          customer_name: existingOrder.customer_name,
          customer_phone: existingOrder.customer_phone,
          address: existingOrder.address,
          items: Array.isArray(existingOrder.items) ? existingOrder.items : normalizedItems,
          products: existingOrder.products || finalProductsSummary,
          quantity: existingOrder.quantity || totalQuantity,
          subtotal: state.subtotal,
          delivery_fee: existingOrder.delivery_charge ?? state.delivery_fee,
          grand_total: existingOrder.total_amount ?? state.grand_total,
          custom_details: parseObjSafe(existingOrder.custom_details),
          currency,
        };
        resetStateAfterCommit(state, existingOrder.order_id);
        turnTracker.stateDirty = true;
        return {
          ok: true,
          ...existingReceipt,
          instruction:
            'Write a self-contained confirmation message directly in your reply including the order_id, every item with quantity and price, delivery fee, and grand total.',
        };
      }
    }

    if (insertErr) {
      await redisConnection.del(idemRedisKey).catch(() => {});
      console.error('[agentTools] Order insert error:', insertErr.message);
      return { ok: false, error: 'DB_INSERT_FAILED', message: 'Temporary database error while saving order.' };
    }

    await redisConnection.set(idemRedisKey, generatedOrderId, 'EX', 86400).catch(() => {});

    const committedReceipt = {
      action: 'created',
      order_id: generatedOrderId,
      customer_name: finalCustomerName,
      customer_phone: finalPhone,
      address: finalAddress,
      items: normalizedItems,
      products: finalProductsSummary,
      quantity: totalQuantity,
      subtotal: state.subtotal,
      delivery_fee: state.delivery_fee,
      grand_total: state.grand_total,
      custom_details: mergedCustomDetails,
      currency,
    };

    resetStateAfterCommit(state, generatedOrderId);
    turnTracker.stateDirty = true;
    turnTracker.committedOrder = committedReceipt;

    return {
      ok: true,
      ...committedReceipt,
      instruction:
        'Write a self-contained confirmation message directly in your reply including the order_id, every item with quantity and price, delivery fee, and grand total. NEVER say "details below" without writing them.',
    };

  }

  // ── TOOL 4: get_order_status (Strictly Phone-Verified & Tenant-Isolated) ──
  if (toolName === 'get_order_status') {
    const candidatePhone =
      cleanString(args.phone_number) ||
      (platform === 'whatsapp' ? cleanString(senderId) : null) ||
      cleanString(state.phone_number) ||
      cleanString(activePendingOrder?.customer_phone);

    const requestedOrderId = cleanString(args.order_id);
    const digits = normalizeDigits(candidatePhone);

if (!digits || digits.length < 6) {
      return {
        ok: false,
        error: 'PHONE_REQUIRED',
        message:
          'For customer privacy, politely ask the customer for the phone number they used to place the order before checking order status.',
      };
    }

    if (sandboxMode) {
      const filtered = (Array.isArray(sandboxOrders) ? sandboxOrders : [])
        .filter((o) => {
          if (!phonesMatch(o?.customer_phone, candidatePhone)) return false;
          if (
            requestedOrderId &&
            String(o?.order_id || '').toLowerCase() !== requestedOrderId.toLowerCase()
          ) {
            return false;
          }
          return true;
        })
        .slice(0, 5);

      if (filtered.length === 0) {
        return {
          ok: true,
          found: false,
          sandbox: true,
          orders: [],
          message: requestedOrderId
            ? `No sandbox order matching ${requestedOrderId} was found for that phone number in this test session.`
            : 'No sandbox orders found for that phone number in this test session.',
        };
      }

      return {
        ok: true,
        found: true,
        sandbox: true,
        orders: filtered.map((o) => ({
          order_id: o.order_id,
          status: o.status || 'pending',
          products: o.products,
          items: Array.isArray(o.items) ? o.items : [],
          quantity: o.quantity,
          delivery_fee: o.delivery_charge || 0,
          total_amount: o.total_amount || 0,
          currency,
          created_at: o.created_at,
          updated_at: o.updated_at || o.created_at,
        })),
      };
    }

    const suffix = digits.length >= 9 ? digits.slice(-9) : digits;
    let query = supabase
      .from('orders')
      .select('order_id, status, products, items, quantity, delivery_charge, total_amount, customer_phone, created_at, updated_at')
      .eq('org_id', orgId)
      .ilike('customer_phone', `%${suffix}%`)
      .order('created_at', { ascending: false })
      .limit(10);

    if (requestedOrderId) {
      query = query.ilike('order_id', requestedOrderId);
    }

    const { data: rows, error } = await query;
    if (error) {
      console.error('[agentTools] get_order_status error:', error.message);
      return { ok: false, error: 'STATUS_LOOKUP_FAILED' };
    }

    const verifiedRows = (rows || []).filter((r) => phonesMatch(r.customer_phone, candidatePhone)).slice(0, 5);

    if (verifiedRows.length === 0) {
      return {
        ok: true,
        found: false,
        orders: [],
        message: requestedOrderId
          ? `No order matching ${requestedOrderId} was found for that phone number.`
          : 'No orders found for that phone number.',
      };
    }

    return {
      ok: true,
      found: true,
      orders: verifiedRows.map((o) => ({
        order_id: o.order_id,
        status: o.status,
        products: o.products,
        items: Array.isArray(o.items) ? o.items : [],
        quantity: o.quantity,
        delivery_fee: o.delivery_charge || 0,
        total_amount: o.total_amount || 0,
        currency,
        created_at: o.created_at,
        updated_at: o.updated_at,
      })),
    };
  }

  // ── TOOL 5: send_product_images (Strictly DB-Verified URLs) ──
  if (toolName === 'send_product_images') {
    const reqIds = Array.isArray(args.product_ids) ? args.product_ids.map((id) => String(id).trim()) : [];
    if (reqIds.length === 0) {
      return { ok: false, error: 'NO_PRODUCT_IDS' };
    }

    const mode = args.mode === 'candidates' || reqIds.length > 1 ? 'candidates' : 'single';
    const matchedProds = reqIds
      .map((id) => (storeProducts || []).find((p) => String(p.id) === id))
      .filter(Boolean);

    if (matchedProds.length === 0) {
      return { ok: false, error: 'PRODUCTS_NOT_FOUND' };
    }

    let urls = [];
    if (mode === 'candidates') {
      urls = matchedProds
        .map((p) => extractProductImageUrls(p)[0])
        .filter(Boolean)
        .slice(0, 3);
    } else {
      urls = extractProductImageUrls(matchedProds[0]).slice(0, 6);
    }

    if (urls.length === 0) {
      return { ok: false, error: 'NO_IMAGES_AVAILABLE', message: 'Selected product has no photos stored.' };
    }

    turnTracker.imagesToSend = [...new Set([...turnTracker.imagesToSend, ...urls])].slice(0, 6);

    return {
      ok: true,
      queued_image_count: urls.length,
      mode,
      note: 'Verified photos will be delivered alongside your reply. NEVER write raw image URLs in your text reply.',
    };
  }

 // ── TOOL 6: escalate_to_human ──
  if (toolName === 'escalate_to_human') {
    const reason = cleanString(args.reason) || 'Customer requested human assistance';
    const escalationContact = cleanString(botConfig?.support_contact);

    turnTracker.handover = true;
    turnTracker.handoverReason = reason;

    return {
      ok: true,
      notified: true,
      support_contact: escalationContact || null,
      instruction: escalationContact
        ? `Inform the customer naturally in their active language that a team member has been notified and will join soon, and share this support contact: ${escalationContact}. Continue assisting politely if they ask anything else.`
        : 'Inform the customer naturally in their active language that a team member has been notified and will join soon. Do NOT invent a support contact or write placeholder text like "our support team". Continue assisting politely if they ask anything else.',
    };
  }

  return { ok: false, error: `UNKNOWN_TOOL: ${toolName}` };
}

function resetStateAfterCommit(state, committedOrderId) {
  state.stage = 'IDLE';
  state.mode = 'create_new';
  state.target_order_id = null;
  state.last_order_id = committedOrderId;
  state.last_suggested_products = [];
  state.items = [];
  state.customer_name = null;
  state.phone_number = null;
  state.delivery_address = null;
  state.delivery_zone = null;
  state.delivery_fee = 0;
  state.subtotal = 0;
  state.grand_total = 0;
  state.custom_details = {};
  state.vip_profile_applied = false;
  state.checkout_idempotency_key = null;
}
