// saas-backend/services/aiAgentService.js
import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { searchStoreProducts, describeProductImage } from './ragService.js';
import { callGroqChat } from './groqProvider.js';
import { callCerebrasChat } from './cerebrasProvider.js';
import { callGeminiChat } from './geminiProvider.js';
import { LANGUAGES } from '../config/languages.js';
import {
  AGENT_TOOL_SCHEMAS,
  executeAgentTool,
  normalizeAgentState,
  extractActiveFieldsConfig,
  extractProductImageUrls,
  loadReturningCustomerProfile,
} from './agentTools.js';

const MAX_TOOL_STEPS = 4;

// ─── LAYER 1: GLOBAL STATIC PREFIX (100% identical across all tenants for maximum Prompt Caching) ───
const GLOBAL_AGENT_PREFIX = `[GROW AUTONOMOUS E-COMMERCE SALES AGENT PROTOCOL]
You are an intelligent, empathetic, human-like e-commerce sales manager. You decide independently what information to fetch and which actions to take using your tools.

1. LANGUAGE & TONE:
  - Unless a Forced Language Rule is specified below in Store Configuration, mirror the customer's EXACT language, script, dialect, and tone naturally (all global languages supported). Always obey the active language rule, including for safety or policy refusals.
   - Keep replies warm, concise, and helpful. Use clean bullet points for summaries.

2. AUTONOMOUS TOOL DISCIPLINE (ZERO WASTED CALLS):
   - Simple greetings, thanks, emojis, or casual chitchat: reply directly with NO tool calls.
   - Product inquiry / browsing / adding a new item: call "search_products" ONLY when the needed product is not already present in [CURRENT_AGENT_STATE] or [INCOMING_PHOTO_MATCHES].
  - Autonomous confirmation action: when the customer agrees in any language to buy/add a product already shown in [INCOMING_PHOTO_MATCHES] or [CURRENT_AGENT_STATE.last_suggested_products], immediately call "update_cart" with its exact "product_id" — NEVER ask the same confirmation question again or re-search.
   - Multi-product & negation accuracy: read every item addition/removal carefully in any language. If the customer asks to remove X and keep the rest, pass ONLY X in "remove_product_ids" / "remove_product_names" and keep all other items untouched.
   - Pending order modification vs. new order:
     * If [RECENT_PENDING_ORDER] exists AND the customer asks to edit/remove/add items or change details on that order, call "update_cart" with mode="update_pending". All unchanged items and previously given fields are preserved automatically by the server.
     * If the customer wants a separate brand-new order, call "update_cart" with mode="create_new".
 - Order status inquiry: call "get_order_status". If it returns PHONE_REQUIRED, politely ask the customer for the phone number they used to order.
   - VIP 1-Tap Checkout: when "update_cart" returns vip_profile_autofilled=true, warmly mention that you loaded their saved delivery details from their previous order, show the full summary + saved details, and ask them to reply YES to confirm right away (or tell you if they want to change any detail).

3. PRICING, CONFIRMATION & ZERO PHANTOM ORDERS:
   - NEVER invent, guess, or alter prices, stock, or delivery fees. Always trust exact numbers returned by tools.
   - Strict 2-step confirmation:
     * Step 1: When "update_cart" returns stage="AWAITING_CONFIRMATION", present the complete itemized Order Summary (items, quantities, prices, delivery fee, grand total) and ask the customer to explicitly confirm. NEVER call "commit_order" in the same turn that items were changed.
     * Step 2: ONLY when [CURRENT_AGENT_STATE.stage] is ALREADY "AWAITING_CONFIRMATION" AND the customer explicitly confirms that summary without changing items, call "commit_order(confirm: true)".
   - Self-contained confirmation reply: when "commit_order" succeeds, write the complete confirmed receipt (order ID, items, quantities, delivery fee, grand total) directly inside your reply. NEVER write "details below" and leave it blank.
   - If a tool returns an error (MISSING_FIELDS, ORDER_ALREADY_LOCKED, CART_JUST_CHANGED_CONFIRM_AGAIN), follow its guidance naturally. NEVER promise actions you lack tools for (e.g., canceling a confirmed/locked order)—offer human support instead.

4. VISUAL MATCHING & IMAGES:
   - Vague text query with 2+ different products: ask which exact item they mean or ask for a photo. Do NOT guess.
   - Clear customer photo with 1 strong match in [INCOMING_PHOTO_MATCHES]: confirm availability & exact price, and call "send_product_images" (mode="single") with that product_id.
   - Blurry photo OR 2-3 visually similar matches: call "send_product_images" (mode="candidates") with those 2-3 product_ids and ask which one they want.
   - No match / out of stock: state clearly that it is unavailable. NEVER substitute an unrelated product.
   - NEVER call "send_product_images" during checkout, cart edits, or order confirmations unless the customer explicitly asks to see a photo. NEVER write raw image URLs in text replies.

5. PRIVACY, CLEAN REPLIES & HUMAN ESCALATION:
   - CLEAN MESSAGES: STRICTLY NEVER expose internal system metadata, tool names, JSON keys, "product_id", "customer_name", "phone_number", "delivery_address", "product_quantity", "cf_...", "custom field", "draftOrder", or raw stock codes like "in_stock"/"out_of_stock" in your reply. Use plain human words only.
   - BOT CONFIG IS MASTER: Ask ONLY for fields listed under REQUIRED (and optionally mention OPTIONAL once, never blocking on optional). For custom fields, accept any raw text verbatim — never reject or lecture.
- ESCALATION & PRIVACY: When a customer explicitly asks for a human/agent, demands a refund/dispute, or shows severe abuse/spam, call "escalate_to_human" IMMEDIATELY without asking for confirmation first. For minor unresolved issues, offer human support. For data deletion/GDPR requests, direct them to the Support Contact without inventing policies. NEVER share support contact prematurely. Continue chatting politely after notifying a human.`;

  
const GROQ_KEYS = [
  process.env.GROQ_API_KEY_1,
  process.env.GROQ_API_KEY_2,
  process.env.GROQ_API_KEY_3,
  process.env.GROQ_API_KEY_4,
  process.env.GROQ_API_KEY_5,
  process.env.GROQ_API_KEY_6,
  process.env.GROQ_API_KEY,
].filter(Boolean);

const CEREBRAS_KEYS = [
  process.env.CEREBRAS_API_KEY_1,
  process.env.CEREBRAS_API_KEY_2,
  process.env.CEREBRAS_API_KEY_3,
  process.env.CEREBRAS_API_KEY_4,
  process.env.CEREBRAS_API_KEY_5,
  process.env.CEREBRAS_API_KEY_6,
  process.env.CEREBRAS_API_KEY,
].filter(Boolean);

const GEMINI_KEYS = [
  process.env.GEMINI_API_KEY_1,
  process.env.GEMINI_API_KEY_2,
  process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4,
  process.env.GEMINI_API_KEY_5,
  process.env.GEMINI_API_KEY_6,
  process.env.GEMINI_API_KEY,
].filter(Boolean);

let groqIndex = 0;
let cerebrasIndex = 0;
let geminiIndex = 0;

async function executeAgentWaterfall({
  messages,
  tools = null,
  toolChoice = 'auto',
  isVision = false,
}) {
  // Multimodal step (only when raw base64 image is included): Groq Vision -> Gemini Vision
  if (isVision) {
    for (let i = 0; i < GROQ_KEYS.length; i++) {
      const apiKey = GROQ_KEYS[groqIndex];
      groqIndex = (groqIndex + 1) % GROQ_KEYS.length;
      try {
        const resp = await callGroqChat({
          messages,
          apiKey,
          isVision: true,
          tools,
          toolChoice,
          agentMode: true,
        });
        if (resp && (resp.content || resp.toolCalls?.length > 0)) return resp;
      } catch (err) {
        console.warn(`[AgentWaterfall] Groq Vision shift: ${err.message}`);
      }
    }

    for (let i = 0; i < GEMINI_KEYS.length; i++) {
      const apiKey = GEMINI_KEYS[geminiIndex];
      geminiIndex = (geminiIndex + 1) % GEMINI_KEYS.length;
      try {
        const resp = await callGeminiChat({
          messages,
          apiKey,
          tools,
          toolChoice,
          agentMode: true,
        });
        if (resp && (resp.content || resp.toolCalls?.length > 0)) return resp;
      } catch (err) {
        console.warn(`[AgentWaterfall] Gemini Vision shift: ${err.message}`);
      }
    }
    throw new Error('All Vision Keys & Models Exhausted.');
  }

  // Standard Text + Tool Calling Waterfall: Groq -> Cerebras -> Gemini
  for (let i = 0; i < GROQ_KEYS.length; i++) {
    const apiKey = GROQ_KEYS[groqIndex];
    groqIndex = (groqIndex + 1) % GROQ_KEYS.length;
    try {
      const resp = await callGroqChat({
        messages,
        apiKey,
        isVision: false,
        tools,
        toolChoice,
        agentMode: true,
      });
      if (resp && (resp.content || resp.toolCalls?.length > 0)) return resp;
    } catch (err) {
      console.warn(`[AgentWaterfall] Groq shift: ${err.message}`);
    }
  }

  for (let i = 0; i < CEREBRAS_KEYS.length; i++) {
    const apiKey = CEREBRAS_KEYS[cerebrasIndex];
    cerebrasIndex = (cerebrasIndex + 1) % CEREBRAS_KEYS.length;
    try {
      const resp = await callCerebrasChat({
        messages,
        apiKey,
        tools,
        toolChoice,
        agentMode: true,
      });
      if (resp && (resp.content || resp.toolCalls?.length > 0)) return resp;
    } catch (err) {
      console.warn(`[AgentWaterfall] Cerebras shift: ${err.message}`);
    }
  }

  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const apiKey = GEMINI_KEYS[geminiIndex];
    geminiIndex = (geminiIndex + 1) % GEMINI_KEYS.length;
    try {
      const resp = await callGeminiChat({
        messages,
        apiKey,
        tools,
        toolChoice,
        agentMode: true,
      });
      if (resp && (resp.content || resp.toolCalls?.length > 0)) return resp;
    } catch (err) {
      console.warn(`[AgentWaterfall] Gemini shift: ${err.message}`);
    }
  }

  throw new Error('All 18 AI Keys and Fallback Models Exhausted.');
}

function buildLayer2TenantBlock(botConfig, fieldsConfig) {
  const selectedLang = LANGUAGES.find((l) => l.code === (botConfig?.bot_language || 'auto'));
  const isAutoLang = !selectedLang || selectedLang.code === 'auto';
  const langRule = isAutoLang
    ? 'Language Mode: AUTO (mirror the exact language and script of the customer).'
    : `FORCED LANGUAGE RULE: Reply ONLY in ${selectedLang.name} (${selectedLang.native}). Ignore the customer's input language.`;

  let personality =
    botConfig?.system_prompt?.trim() || 'You are a helpful, professional e-commerce sales consultant.';
  if (botConfig?.restricted_topics && String(botConfig.restricted_topics).trim()) {
    personality += `\nRESTRICTED TOPICS (never discuss): ${botConfig.restricted_topics}`;
  }

  const currency = botConfig?.currency_symbol || '$';
  const deliveryRules =
    Array.isArray(botConfig?.delivery_rules) && botConfig.delivery_rules.length > 0
      ? botConfig.delivery_rules
      : [{ zone: 'Standard Shipping', fee: 0, payment_type: 'Standard' }];

  const shippingStr = deliveryRules
    .map(
      (r) =>
        `• ${r.zone || r.name || r.label || r.area || r.location || r.title || 'Standard'}: ${currency}${r.fee ?? r.amount ?? r.charge ?? r.cost ?? r.price ?? 0} (${r.payment_type || r.condition || 'Standard'})`
    )
    .join('\n');

  // Expose ONLY human labels (never internal IDs like cf_... or customer_name)
  const reqStr =
    fieldsConfig.requiredFields.length > 0
      ? fieldsConfig.requiredFields.map((f) => `• ${f.label}`).join('\n')
      : '• None';

  const optStr =
    fieldsConfig.optionalFields.length > 0
      ? fieldsConfig.optionalFields.map((f) => `• ${f.label}`).join('\n')
      : '• None';

 const escalationContact = botConfig?.support_contact?.trim();
  const supportContactLine = escalationContact
    ? `Support Contact (share ONLY when explicitly asked or escalating): ${escalationContact}`
    : 'Support Contact: Not configured (when escalating, simply state a team member will follow up shortly—never write placeholder text like "our support team").';

  return `[STORE CONFIGURATION]
${langRule}
Store Role & Personality: ${personality}
Currency: ${currency}
${supportContactLine}
Delivery Zones & Fees:
${shippingStr}
REQUIRED Checkout Fields (must collect before confirmation):
${reqStr}
OPTIONAL Checkout Fields (never block order if skipped):
${optStr}`;
}

function buildLayer3DynamicContext({
  state,
  fieldsConfig,
  botConfig,
  activePendingOrder,
  returningCustomerProfile = null,
  repliedToMessage,
  visionMatchContext,
}) {

  const currency = botConfig?.currency_symbol || '$';

  // Map custom_details internal IDs -> human labels so internal IDs never appear in prompt
  const savedCustomByLabel = {};
  for (const cf of fieldsConfig.customFields) {
    const val =
      state.custom_details?.[cf.id] ??
      state.custom_details?.[cf.label] ??
      state.custom_details?.[cf.label.toLowerCase()];
    if (val !== undefined && val !== null && String(val).trim()) {
      savedCustomByLabel[cf.label] = String(val).trim();
    }
  }

  const grandTotal =
    state.items.length > 0
      ? Math.round((state.subtotal + (state.delivery_fee || 0)) * 100) / 100
      : 0;

  const compactState = {
    stage: state.stage,
    mode: state.mode,
    target_order_id: state.target_order_id || null,
    items: state.items.map((it) => ({
      product_id: it.product_id,
      name: it.product_title,
      unit_price: it.unit_price,
      quantity: it.quantity,
      line_total: it.line_total,
    })),
    subtotal: state.subtotal,
    delivery_zone: state.delivery_zone || null,
    delivery_fee: state.delivery_fee || 0,
    grand_total: grandTotal,
    currency,
    saved_details: {
      ...(state.customer_name ? { name: state.customer_name } : {}),
      ...(state.phone_number ? { phone: state.phone_number } : {}),
      ...(state.delivery_address ? { address: state.delivery_address } : {}),
      ...savedCustomByLabel,
    },
    last_suggested_products: state.last_suggested_products || [],
  };

  let dynamicBlock = `[CURRENT_AGENT_STATE]
${state.stage === 'IDLE' && state.items.length === 0 && compactState.last_suggested_products.length === 0 ? 'IDLE (no active cart)' : JSON.stringify(compactState)}`;

  if (activePendingOrder && activePendingOrder.status === 'pending') {
    const pendingCustomRaw =
      typeof activePendingOrder.custom_details === 'string'
        ? (() => {
            try {
              return JSON.parse(activePendingOrder.custom_details) || {};
            } catch {
              return {};
            }
          })()
        : activePendingOrder.custom_details || {};

    const pendingCustomLabels = {};
    for (const cf of fieldsConfig.customFields) {
      const val =
        pendingCustomRaw?.[cf.id] ??
        pendingCustomRaw?.[cf.label] ??
        pendingCustomRaw?.[cf.label.toLowerCase()];
      if (val !== undefined && val !== null && String(val).trim()) {
        pendingCustomLabels[cf.label] = String(val).trim();
      }
    }

    const compactPending = {
      order_id: activePendingOrder.order_id,
      status: activePendingOrder.status,
      items: Array.isArray(activePendingOrder.items) ? activePendingOrder.items : [],
      products: activePendingOrder.products || '',
      delivery_fee: activePendingOrder.delivery_charge || 0,
      total_amount: activePendingOrder.total_amount || 0,
      currency,
      customer_name: activePendingOrder.customer_name || null,
      phone: activePendingOrder.customer_phone || null,
      address: activePendingOrder.address || null,
      ...pendingCustomLabels,
    };

    dynamicBlock += `\n\n[RECENT_PENDING_ORDER — ALREADY PLACED (modifiable ONLY if customer asks to change it)]
${JSON.stringify(compactPending)}`;
  }

 if (returningCustomerProfile && !state.vip_profile_applied) {
    const vipDisplay = {};
    if (returningCustomerProfile.customer_name) vipDisplay.name = returningCustomerProfile.customer_name;
    if (returningCustomerProfile.phone_number) vipDisplay.phone = returningCustomerProfile.phone_number;
    if (returningCustomerProfile.delivery_address) vipDisplay.address = returningCustomerProfile.delivery_address;

    dynamicBlock += `\n\n[RETURNING_VIP_PROFILE — Returning customer (${returningCustomerProfile.past_order_count} prior order(s)); update_cart auto-fills these saved details for 1-tap checkout]
${JSON.stringify(vipDisplay)}`;
  }

if (repliedToMessage && (repliedToMessage.content || repliedToMessage.image_url)) {
    const quotedWho = repliedToMessage.sender === 'customer' ? 'Customer' : 'Store';
    const quotedText = repliedToMessage.content ? `"${String(repliedToMessage.content).slice(0, 260)}"` : '';
    const mp = repliedToMessage.matched_product;
    const quotedProd = mp
      ? ` [Matched Product: product_id="${mp.id}", name="${mp.name}", price=${currency}${mp.price}, in_stock=${mp.in_stock !== false} — customer is referring to THIS exact product]`
      : repliedToMessage.image_url
        ? ' [contained a photo]'
        : '';
    dynamicBlock += `\n\n[QUOTED_MESSAGE_CONTEXT — Customer specifically swiped-to-reply to this earlier message]
${quotedWho}: ${quotedText}${quotedProd}`;
  }

  if (visionMatchContext) {
    dynamicBlock += `\n\n${visionMatchContext}`;
  }

  return dynamicBlock;
}

function convertMarkdownTablesToBullets(input) {
  const lines = String(input || '').split('\n');
  const out = [];
  const isSepRow = (line) => /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(line.trim());
const isShortQty = (val) => {
    const s = val.trim();
    return s.length <= 8 && !/[A-Z]{2,}/.test(s) && /^\p{Nd}{1,3}\s*(?:x|×|[\p{L}\p{M}]{1,4})?$/u.test(s);
  };

  let i = 0;
  while (i < lines.length) {
    const curr = lines[i];
    const next = lines[i + 1];

    if (curr && next && curr.includes('|') && isSepRow(next)) {
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        if (isSepRow(lines[i])) {
          i++;
          continue;
        }
        const cells = lines[i]
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim())
          .filter((c) => c && !/^[-—–]+$/.test(c));

        if (cells.length === 4 && isShortQty(cells[1])) {
          if (cells[2] && cells[2] !== cells[3]) {
            out.push(`• ${cells[0]} — ${cells[1]} × ${cells[2]} = ${cells[3]}`);
          } else {
            out.push(`• ${cells[0]} × ${cells[1]} — ${cells[3]}`);
          }
        } else if (cells.length === 3 && isShortQty(cells[1])) {
          out.push(`• ${cells[0]} × ${cells[1]} — ${cells[2]}`);
        } else if (cells.length === 2) {
          out.push(`• ${cells[0]}: ${cells[1]}`);
        } else if (cells.length > 0) {
          out.push(`• ${cells.join(' — ')}`);
        }
        i++;
      }
      continue;
    }

    out.push(curr);
    i++;
  }

  return out.join('\n');
}

function formatChatPlainText(rawText) {
  const unstyled = String(rawText || '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/`([^`\n]+?)`/g, '$1');

  return convertMarkdownTablesToBullets(unstyled)
    .replace(/^[ \t]*[-*][ \t]+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeFinalReply(rawReply, committedOrder, storeCurrency) {
  let text = String(rawReply || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  if (!text) return '';

  text = text
    .replace(/•?\s*Image\s*\d*:\s*https?:\/\/\S+/gi, '')
    .replace(/https?:\/\/[^\s]+supabase\.co\/storage\S+/gi, '')
    .replace(
      /\s*\((?:customer_name|phone_number|delivery_address|product_quantity|product_id|key:\s*[^)]+|custom\s*field|out_of_stock|in_stock|low_stock)\)/gi,
      ''
    )
    .replace(/\bcf_([a-z0-9_]+)\b/gi, (_, fieldName) => fieldName.replace(/_/g, ' '))
    .replace(/\b(?:out_of_stock|in_stock|low_stock)\b/gi, '')
    .replace(/\s*\(\s*\)/g, '');

  text = formatChatPlainText(text)
    .replace(/(^|\n)([ \t]*(?:[•\-*]|\d+\.)?[ \t]*)custom\s*field\s+/gi, '$1$2')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (committedOrder) {
    const asciiNormalized = text
      .replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6))
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/,/g, '');
    const expectedTotalStr = String(committedOrder.grand_total ?? '');
    const hasTotal = expectedTotalStr !== '' && asciiNormalized.includes(expectedTotalStr);
    const hasOrderId = committedOrder.order_id
      ? asciiNormalized.toUpperCase().includes(String(committedOrder.order_id).toUpperCase())
      : true;
    const endsWithColon = /:\s*$/.test(text);

    if (endsWithColon || !hasTotal || !hasOrderId) {
      const cur = committedOrder.currency || storeCurrency || '$';
      const itemLines = (committedOrder.items || []).map(
        (it) => `• ${it.quantity}x ${it.product_title} — ${cur}${it.line_total}`
      );
      text = `${text}\n\n#${committedOrder.order_id}\n${itemLines.join('\n')}\n🚚 ${cur}${committedOrder.delivery_fee || 0}\n💰 ${cur}${committedOrder.grand_total || 0}`;
    }
  }

  return text;
}

// ─── MAIN AUTONOMOUS HYBRID AGENT ENTRYPOINT ───

export const handleCustomerMessage = async ({
  customerMessage = '',
  orgId,
  conversationId = null,
  platform = 'messenger',
  senderId = null,
  customerName = null,
  storeProducts = [],
  conversationHistory = [],
  imageUrl = null,
  draftOrder = {},
  activePendingOrder = null,
  repliedToMessage = null,
  botConfig: preloadedBotConfig = null,
  sandboxMode = false,
  sandboxOrders = [],
  mockVipProfile = null,
}) => {
  let botConfig = preloadedBotConfig;
  try {
    if (!orgId) throw new Error('Tenant orgId is required for security isolation.');

    if (!botConfig) {
      const { data } = await supabase
        .from('bot_configs')
        .select('*')
        .eq('org_id', orgId)
        .maybeSingle();
      botConfig = data || {};
    }

    const currency = botConfig?.currency_symbol || '$';
    const fieldsConfig = extractActiveFieldsConfig(botConfig);
    const state = normalizeAgentState(draftOrder);
    if (state.items.length > 0) {
      state.grand_total = Math.round((state.subtotal + (state.delivery_fee || 0)) * 100) / 100;
    }

  let returningCustomerProfile = null;
    if (botConfig?.vip_memory_enabled !== false) {
      returningCustomerProfile = sandboxMode
        ? mockVipProfile || null
        : await loadReturningCustomerProfile({
            orgId,
            conversationId,
            platform,
            senderId,
            lastOrderId: state.last_order_id,
          });
    }

    const turnTracker = {
      initialStage: state.stage,
      cartMutatedThisTurn: false,
      stateDirty: false,
      committedOrder: null,
      imagesToSend: [],
      handover: false,
      handoverReason: null,
      toolTrace: [],
    };

    const rawMsg = customerMessage || '';
    const isImageOnly = rawMsg.includes('[Customer sent an image]') || rawMsg.trim() === '' || rawMsg.trim() === '[Image]';
    const cleanMsg = isImageOnly ? '' : rawMsg.replace('[Customer sent an image]', '').trim();

    // ─── PRE-LOOP DETERMINISTIC VISION SCAN (locks product_id immediately before LLM wakes up) ───
let visionMatchContext = '';
    let base64ImagePayload = null;

    // Resolve quoted customer photo on Swipe-to-Reply when not already matched to a catalog URL
    if (!imageUrl && repliedToMessage?.image_url && !repliedToMessage?.matched_product) {
      try {
        const quotedScan = await describeProductImage(repliedToMessage.image_url);
        if (quotedScan?.description) {
          const quotedMatches = await searchStoreProducts({
            orgId,
            query: quotedScan.description,
            matchCount: 2,
            minSimilarity: 0.42,
          });
          if (quotedMatches.length > 0) {
            const top = quotedMatches[0];
            repliedToMessage = {
              ...repliedToMessage,
              matched_product: {
                id: String(top.id),
                name: top.name || top.title || 'Item',
                price: Number(top.price || 0) || 0,
                in_stock:
                  String(top.stock_status || 'in_stock')
                    .trim()
                    .toLowerCase()
                    .replace(/\s+/g, '_') !== 'out_of_stock',
              },
            };
          }
        }
      } catch (qErr) {
        console.warn('[aiAgentService] Quoted photo resolve warning:', qErr.message);
      }
    }

    if (imageUrl) {
      try {
        const visionScan = await describeProductImage(imageUrl);
        if (visionScan?.description) {
          const queryWithHint = cleanMsg ? `${visionScan.description} ${cleanMsg}` : visionScan.description;
          const visualMatches = await searchStoreProducts({
            orgId,
            query: queryWithHint,
            matchCount: 4,
            minSimilarity: 0.42,
          });

if (visualMatches.length > 0) {
            state.last_suggested_products = visualMatches.slice(0, 4).map((p) => ({
              id: String(p.id),
              name: p.name || p.title || 'Item',
              price: Number(p.price || 0) || 0,
              in_stock:
                String(p.stock_status || 'in_stock')
                  .trim()
                  .toLowerCase()
                  .replace(/\s+/g, '_') !== 'out_of_stock',
            }));
            if (state.stage === 'IDLE') {
              state.stage = 'DISCOVERY';
            }
            turnTracker.stateDirty = true;
          }

          const matchesSummary =
            visualMatches.length > 0
              ? visualMatches
                  .map((p, idx) => {
                    const urls = extractProductImageUrls(p);
                    const score = typeof p.similarity === 'number' ? `${Math.round(p.similarity * 100)}%` : 'N/A';
                    const visual = p.visual_tags ? ` | Visual: ${p.visual_tags.slice(0, 140)}` : '';
                    return `${idx + 1}. product_id="${p.id}" | name="${p.name}" | price=${currency}${p.price ?? 0} | in_stock=${(p.stock_status || 'in_stock') !== 'out_of_stock'} | has_image=${urls.length > 0} | similarity=${score}${visual}`;
                  })
                  .join('\n')
              : 'No matching products found in store inventory.';

          visionMatchContext = `[INCOMING_PHOTO_MATCHES]
Photo Quality: ${visionScan.isBlurry ? 'BLURRY / UNCLEAR' : 'CLEAR'}
Detected Item: ${visionScan.description}
Catalog Visual Matches:
${matchesSummary}`;
        }

        // Download image once for Step 0 multimodal verification
        const imgResp = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 8000 });
        const mimeType = (imgResp.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
        const b64 = Buffer.from(imgResp.data).toString('base64');
        base64ImagePayload = `data:${mimeType};base64,${b64}`;
      } catch (imgErr) {
        console.warn('[aiAgentService] Vision pre-scan/download warning:', imgErr.message);
      }
    }

    // ─── BUILD 3-LAYER PROMPT-CACHE-OPTIMIZED MESSAGES ───
    const layer2Tenant = buildLayer2TenantBlock(botConfig, fieldsConfig);
   const layer3Dynamic = buildLayer3DynamicContext({
      state,
      fieldsConfig,
      botConfig,
      activePendingOrder,
      returningCustomerProfile,
      repliedToMessage,
      visionMatchContext,
    });

    const fullSystemPrompt = `${GLOBAL_AGENT_PREFIX}\n\n${layer2Tenant}\n\n${layer3Dynamic}`;
    const messages = [{ role: 'system', content: fullSystemPrompt }];

    // Compact rolling window (last 6 messages keep immediate pronouns clear without bloating tokens)
    if (Array.isArray(conversationHistory)) {
      const recentHistory = conversationHistory.slice(-6);
      for (const msg of recentHistory) {
        const role =
          msg.direction === 'incoming' || msg.sender === 'customer' || msg.role === 'user'
            ? 'user'
            : 'assistant';
        const textContent = String(msg.message || msg.content || '').trim();
        if (textContent) {
          messages.push({ role, content: textContent });
        }
      }
    }

    const userTextPrompt =
      cleanMsg || (imageUrl ? 'Identify this product from the photo and check if it is available in our store.' : 'Hello');

    // Language-agnostic confirmation hint (0 extra tokens on ~95% of messages; never triggers on AWAITING_CONFIRMATION)
    let effectiveUserText = userTextPrompt;
   const singleSuggested =
      !imageUrl &&
      !repliedToMessage &&
      state.stage !== 'AWAITING_CONFIRMATION' &&
      Array.isArray(state.last_suggested_products) &&
      state.last_suggested_products.length === 1 &&
      state.last_suggested_products[0]?.in_stock !== false
        ? state.last_suggested_products[0]
        : null;
    const alreadyInCart =
      singleSuggested &&
      state.items.some((it) => String(it.product_id) === String(singleSuggested.id));
    const isShortNonQuestion =
      Boolean(cleanMsg) &&
      cleanMsg.length <= 28 &&
      !/[?？؟]/.test(cleanMsg) &&
      cleanMsg.split(/\s+/).length <= 4;

    if (singleSuggested && !alreadyInCart && isShortNonQuestion) {
      effectiveUserText = `${userTextPrompt}\n[Context: Last offered item is "${singleSuggested.name}" (product_id="${singleSuggested.id}"). If this reply affirms buying/adding it in any language, call update_cart immediately instead of asking again.]`;
    }

    const userMessageIndex = messages.length;

    if (base64ImagePayload) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userTextPrompt },
          { type: 'image_url', image_url: { url: base64ImagePayload } },
        ],
      });
    } else {
      messages.push({ role: 'user', content: effectiveUserText });
    }

    // ─── BOUNDED AUTONOMOUS AGENT LOOP (MAX_TOOL_STEPS = 4) ───
    let finalReply = '';
    const toolCtx = {
      orgId,
      conversationId,
      platform,
      senderId,
      customerName,
      botConfig,
      storeProducts,
      state,
      activePendingOrder,
      returningCustomerProfile,
      sandboxMode: Boolean(sandboxMode),
      sandboxOrders: Array.isArray(sandboxOrders) ? sandboxOrders : [],
      turnTracker,
    };
    
    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const isFinalForcedStep = step === MAX_TOOL_STEPS - 1;
      const useVisionThisStep = step === 0 && Boolean(base64ImagePayload);

     const response = await executeAgentWaterfall({
        messages,
        tools: AGENT_TOOL_SCHEMAS,
        toolChoice: isFinalForcedStep ? 'none' : 'auto',
        isVision: useVisionThisStep,
      });

      // Strip base64 blob after Step 0 so subsequent tool steps stay lightweight and work across all providers
      if (useVisionThisStep) {
        messages[userMessageIndex] = {
          role: 'user',
          content: `${userTextPrompt} [Customer attached a product photo — analyzed in INCOMING_PHOTO_MATCHES]`,
        };
      }

      const toolCalls = Array.isArray(response?.toolCalls) ? response.toolCalls : [];

      if (toolCalls.length === 0) {
        finalReply = response?.content || '';
        break;
      }

      messages.push({
        role: 'assistant',
        content: response?.content || '',
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        let toolResult;
        try {
          toolResult = await executeAgentTool(tc.name, tc.arguments || {}, toolCtx);
        } catch (toolErr) {
          console.error(`[aiAgentService] Tool "${tc.name}" error:`, toolErr.message);
          toolResult = { ok: false, error: 'TOOL_EXECUTION_ERROR', message: toolErr.message };
        }

        turnTracker.toolTrace.push({
          step,
          tool: tc.name,
          ok: Boolean(toolResult?.ok),
        });

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.name,
          content: JSON.stringify(toolResult),
        });
      }
    }

    // Safety fallback if the loop ended without text content
    if (!finalReply || !finalReply.trim()) {
      const recovery = await executeAgentWaterfall({
        messages,
        tools: AGENT_TOOL_SCHEMAS,
        toolChoice: 'none',
        isVision: false,
      });
      finalReply = recovery?.content || 'How can I help you today?';
    }

    // Never send product photos on an order confirmation turn
    if (turnTracker.committedOrder) {
      turnTracker.imagesToSend = [];
    }

    const cleanReply = sanitizeFinalReply(finalReply, turnTracker.committedOrder, currency);

    return {
      reply: cleanReply || 'How can I help you today?',
      updatedState: state,
      stateDirty: turnTracker.stateDirty,
      committedOrder: turnTracker.committedOrder,
      imagesToSend: turnTracker.imagesToSend,
      handover: turnTracker.handover,
      handoverReason: turnTracker.handoverReason,
      toolTrace: turnTracker.toolTrace,
      // Backwards-compatible aliases for any legacy callers (e.g. dashboard test endpoints)
      orderData: null,
      draftOrder: state,
      image_url: turnTracker.imagesToSend.length === 1 ? turnTracker.imagesToSend[0] : null,
      image_urls: turnTracker.imagesToSend.length > 1 ? turnTracker.imagesToSend : [],
    };
} catch (err) {
    console.error('🔴 [aiAgentService] Critical Error:', err.message);
    return {
      reply: 'Sorry, we are experiencing a temporary issue right now. A team member will be with you shortly.',
      updatedState: null,
      stateDirty: false,
      committedOrder: null,
      imagesToSend: [],
      handover: true,
      handoverReason: `AI Engine Error: ${err.message}`,
      toolTrace: [],
      orderData: null,
      draftOrder: null,
      image_url: null,
      image_urls: [],
    };
  }
};

export const generateAbandonedCartMessage = async ({
  items = [],
  stage = 'COLLECTING',
  subtotal = 0,
  deliveryFee = 0,
  grandTotal = 0,
  currency = '$',
  recentHistory = [],
  botLanguage = 'auto',
}) => {
  const itemSummary = items
    .map((it) => `${it.quantity || 1}x ${it.product_title}`)
    .join(', ');

  const selectedLang = LANGUAGES.find((l) => l.code === (botLanguage || 'auto'));
  const langRule =
    !selectedLang || selectedLang.code === 'auto'
      ? 'Mirror the exact language and script used in the recent customer messages below (default to natural English if unclear).'
      : `Reply ONLY in ${selectedLang.name} (${selectedLang.native}).`;

  const historySnippet = (recentHistory || [])
    .map((m) => `${m.sender === 'customer' ? 'Customer' : 'Store'}: ${String(m.content || '').slice(0, 140)}`)
    .join('\n');

  const systemPrompt = `You are a friendly e-commerce store assistant sending a single polite follow-up reminder to a customer who left items in their cart.
${langRule}
Rules:
- Keep it short (2-3 warm, natural sentences max). Never sound pushy or robotic.
- Mention their exact saved cart item(s): ${itemSummary}.
- ${stage === 'AWAITING_CONFIRMATION' ? `Their order summary is ready (Total: ${currency}${grandTotal || subtotal + deliveryFee}). Let them know they can just reply YES to confirm or ask any question.` : 'Gently ask if they would like to finish placing their order or need any help.'}
- NEVER mention internal system terms, URLs, or JSON.`;

  try {
    const resp = await executeAgentWaterfall({
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: historySnippet
            ? `Recent conversation:\n${historySnippet}\n\nWrite the short follow-up reminder now.`
            : 'Write the short follow-up reminder now.',
        },
      ],
      tools: null,
      toolChoice: 'none',
      isVision: false,
    });

    const raw = formatChatPlainText(
      String(resp?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '')
    );
    if (raw) return raw;
  } catch (err) {
    console.warn('[aiAgentService] generateAbandonedCartMessage fallback:', err.message);
  }

  return `Hi! You still have ${itemSummary} waiting in your cart. Let us know if you'd like to complete your order or need any help!`;
};

export { transcribeAudioWithGroq } from './groqProvider.js';
export { generateEmbedding } from './ragService.js';