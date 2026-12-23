// saas-backend/services/aiAgentService.js
import axios from 'axios';
import { getBotConfigCached } from './cacheService.js';
import { searchStoreProducts, describeProductImage } from './ragService.js';
import {
  routeAgentLlmCall,
  tryRuleBasedFastReply,
  classifyTurnComplexity,
} from './llmRouter.js';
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

// ─── LAYER 1: COMPACT GLOBAL STATIC PREFIX (~320 tokens, 100% cacheable across tenants) ───
const GLOBAL_AGENT_PREFIX = `[GROW SALES AGENT PROTOCOL]
You are a concise, empathetic e-commerce sales assistant.

1. LANGUAGE: Mirror the customer's exact language/script/tone unless a Forced Language Rule is set below. Always obey this rule, including refusals.
2. TOOLS (ZERO WASTED CALLS):
- Greetings/openers with no product mentioned: reply directly with NO tools. NEVER waste turns on generic small talk ("How are you?", "How can I help you today?"). Immediately and politely ask which product they want to order and request the exact product name or a photo.
- Thanks/closing: reply briefly and politely with NO tools.
- Product questions: call "search_products" ONLY if item is not already in [STATE], [CATALOG], or [PHOTO_MATCHES].
- Single in-stock product details (text or clear 1-match photo): give exact name, price, availability, and key details—NEVER waste a turn asking "add to cart?". Immediately ask for the store's REQUIRED fields (in plain human words, skipping any already in [STATE]) to confirm the order, and briefly mention they can also add more products if they want. If [VIP_PROFILE] already covers their details, just ask quantity or confirmation to use saved details.
- When customer agrees to buy, asks to add multiple items, OR replies with checkout details for shown/suggested product(s): call "update_cart" immediately with exact product_id(s) and all provided fields.
- Multi-item edits: pass ONLY removed items in remove_product_ids/names; keep all others intact.
- Pending order edit: if [PENDING_ORDER] exists and customer edits it, use update_cart(mode="update_pending"); for a separate new order use mode="create_new".
- Order status: call "get_order_status" (ask phone if PHONE_REQUIRED).
- VIP 1-tap: if update_cart returns vip_profile_autofilled=true, show full summary + loaded details and invite YES to confirm.
3. PRICING & 2-STEP CONFIRMATION:
- Never invent prices/stock/fees; trust tool numbers only.
- Step 1: When update_cart reaches stage="AWAITING_CONFIRMATION", show itemized summary (items, qty, price, delivery fee, grand total) and ask explicit confirmation. NEVER call commit_order in the same turn items/details changed.
- Step 2: ONLY when [STATE.stage] was ALREADY "AWAITING_CONFIRMATION" and customer confirms without edits, call commit_order(confirm:true).
- Confirmed receipt must include order_id, items, delivery fee, and grand total directly in your reply.
4. IMAGES:
- Clear photo with 1 strong match: call send_product_images(mode="single"), share exact name/price/availability, and if in stock immediately ask for the store's REQUIRED fields to confirm the order (or if they want to add more items).
- Blurry photo or 2-3 close matches: call send_product_images(mode="candidates") and ask which one.
- Unavailable/no match: state clearly; never substitute unrelated items.
- Never send photos during checkout/confirmation unless asked. Never print raw image URLs.
5. CLEAN REPLIES & ESCALATION:
- Never expose tool names, JSON keys, product_id, customer_name, phone_number, delivery_address, cf_*, draftOrder, or raw codes like in_stock/out_of_stock. Use plain human words.
- Ask ONLY for REQUIRED fields (never block on optional; accept custom field text verbatim).
- Call escalate_to_human immediately for human/agent requests, refunds/disputes, or severe abuse. Never invent a support contact.`;

function buildLayer2TenantBlock(botConfig, fieldsConfig, storeProducts = []) {
  const selectedLang = LANGUAGES.find((l) => l.code === (botConfig?.bot_language || 'auto'));
  const isAutoLang = !selectedLang || selectedLang.code === 'auto';
  const langRule = isAutoLang
    ? 'Lang: AUTO (mirror customer).'
    : `FORCED LANG: Reply ONLY in ${selectedLang.name} (${selectedLang.native}).`;

  const personality = (
    botConfig?.system_prompt?.trim() || 'Helpful, concise e-commerce sales assistant.'
  ).slice(0, 420);

  const restricted =
    botConfig?.restricted_topics && String(botConfig.restricted_topics).trim()
      ? `\nRestricted: ${String(botConfig.restricted_topics).trim().slice(0, 180)}`
      : '';

  const currency = botConfig?.currency_symbol || '$';
  const deliveryRules =
    Array.isArray(botConfig?.delivery_rules) && botConfig.delivery_rules.length > 0
      ? botConfig.delivery_rules
      : [{ zone: 'Standard', fee: 0 }];

  const shippingStr = deliveryRules
    .map(
      (r) =>
        `${r.zone || r.name || r.label || r.area || 'Standard'}:${currency}${r.fee ?? r.amount ?? r.charge ?? r.cost ?? r.price ?? 0}`
    )
    .join(' | ');

  const reqStr =
    fieldsConfig.requiredFields.length > 0
      ? fieldsConfig.requiredFields.map((f) => f.label).join(', ')
      : 'None';

  const optStr =
    fieldsConfig.optionalFields.length > 0
      ? fieldsConfig.optionalFields.map((f) => f.label).join(', ')
      : '';

  const escalationContact = botConfig?.support_contact?.trim();
  const supportLine = escalationContact
    ? `\nSupport (share only if asked/escalating): ${escalationContact}`
    : '';

  // For small shops (<=12 products), inline compact catalog saves an entire search_products LLM round-trip
  let quickCatalog = '';
  if (Array.isArray(storeProducts) && storeProducts.length > 0 && storeProducts.length <= 12) {
    const lines = storeProducts.map((p) => {
      const oos =
        String(p?.stock_status || 'in_stock').trim().toLowerCase().replace(/\s+/g, '_') === 'out_of_stock';
      return `${p.id}|${String(p.name || 'Item').slice(0, 42)}|${currency}${p.price ?? 0}${oos ? '|OOS' : ''}`;
    });
    quickCatalog = `\n[CATALOG]\n${lines.join('\n')}`;
  }

  return `[STORE]
${langRule}
Persona: ${personality}${restricted}
Currency: ${currency} | Delivery: ${shippingStr}
REQUIRED fields: ${reqStr}${optStr ? ` | OPTIONAL: ${optStr}` : ''}${supportLine}${quickCatalog}`;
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

  const savedDetails = {};
  if (state.customer_name) savedDetails.name = state.customer_name;
  if (state.phone_number) savedDetails.phone = state.phone_number;
  if (state.delivery_address) savedDetails.address = state.delivery_address;

  for (const cf of fieldsConfig.customFields) {
    const val =
      state.custom_details?.[cf.id] ??
      state.custom_details?.[cf.label] ??
      state.custom_details?.[cf.label.toLowerCase()];
    if (val !== undefined && val !== null && String(val).trim()) {
      savedDetails[cf.label] = String(val).trim();
    }
  }

  let stateLine = 'IDLE';
  if (
    state.stage !== 'IDLE' ||
    state.items.length > 0 ||
    (state.last_suggested_products && state.last_suggested_products.length > 0)
  ) {
    const compact = { stage: state.stage };
    if (state.mode === 'update_pending') {
      compact.mode = state.mode;
      compact.target_order_id = state.target_order_id;
    }
    if (state.items.length > 0) {
      compact.items = state.items.map((it) => ({
        id: it.product_id,
        name: it.product_title,
        price: it.unit_price,
        qty: it.quantity,
      }));
      compact.sub = state.subtotal;
      compact.fee = state.delivery_fee || 0;
      compact.total = Math.round((state.subtotal + (state.delivery_fee || 0)) * 100) / 100;
      if (state.delivery_zone) compact.zone = state.delivery_zone;
    }
    if (Object.keys(savedDetails).length > 0) {
      compact.details = savedDetails;
    }
    if (state.last_suggested_products?.length > 0) {
      compact.suggested = state.last_suggested_products;
    }
    stateLine = JSON.stringify(compact);
  }

  let dynamicBlock = `[STATE] ${stateLine}`;

  if (activePendingOrder && activePendingOrder.status === 'pending') {
    const compactPending = {
      order_id: activePendingOrder.order_id,
      items: Array.isArray(activePendingOrder.items)
        ? activePendingOrder.items.map((it) => ({
            name: it.product_title || it.name,
            qty: it.quantity,
            price: it.unit_price,
          }))
        : activePendingOrder.products || '',
      fee: activePendingOrder.delivery_charge || 0,
      total: activePendingOrder.total_amount || 0,
      name: activePendingOrder.customer_name || undefined,
      phone: activePendingOrder.customer_phone || undefined,
      address: activePendingOrder.address || undefined,
    };
    dynamicBlock += `\n[PENDING_ORDER] ${JSON.stringify(compactPending)}`;
  }

  if (returningCustomerProfile && !state.vip_profile_applied) {
    const vipDisplay = {};
    if (returningCustomerProfile.customer_name) vipDisplay.name = returningCustomerProfile.customer_name;
    if (returningCustomerProfile.phone_number) vipDisplay.phone = returningCustomerProfile.phone_number;
    if (returningCustomerProfile.delivery_address) vipDisplay.address = returningCustomerProfile.delivery_address;
    dynamicBlock += `\n[VIP_PROFILE] ${JSON.stringify(vipDisplay)}`;
  }

  if (repliedToMessage && (repliedToMessage.content || repliedToMessage.image_url)) {
    const who = repliedToMessage.sender === 'customer' ? 'Customer' : 'Store';
    const quotedText = repliedToMessage.content ? `"${String(repliedToMessage.content).slice(0, 140)}"` : '';
    const mp = repliedToMessage.matched_product;
    const quotedProd = mp
      ? ` [Matched: id="${mp.id}", name="${mp.name}", price=${currency}${mp.price}, in_stock=${mp.in_stock !== false}]`
      : repliedToMessage.image_url
        ? ' [photo]'
        : '';
    dynamicBlock += `\n[QUOTED] ${who}: ${quotedText}${quotedProd}`;
  }

  if (visionMatchContext) {
    dynamicBlock += `\n${visionMatchContext}`;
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
      botConfig = (await getBotConfigCached(orgId)) || {};
    }

    const currency = botConfig?.currency_symbol || '$';
    const fieldsConfig = extractActiveFieldsConfig(botConfig);
    const state = normalizeAgentState(draftOrder);
    if (state.items.length > 0) {
      state.grand_total = Math.round((state.subtotal + (state.delivery_fee || 0)) * 100) / 100;
    }

    const rawMsg = customerMessage || '';
    const isImageOnly =
      rawMsg.includes('[Customer sent an image]') || rawMsg.trim() === '' || rawMsg.trim() === '[Image]';
    const cleanMsg = isImageOnly ? '' : rawMsg.replace('[Customer sent an image]', '').trim();

    // 0. RULE-FIRST ZERO-TOKEN FAST PATH (skips LLM + VIP DB query for greetings / thanks / delivery FAQ)
    const fastRule = tryRuleBasedFastReply({
      customerMessage: cleanMsg,
      botConfig,
      state,
      activePendingOrder,
      imageUrl,
      repliedToMessage,
    });

    if (fastRule) {
      return {
        reply: fastRule.reply,
        updatedState: state,
        stateDirty: false,
        committedOrder: null,
        imagesToSend: [],
        handover: false,
        handoverReason: null,
        toolTrace: [{ step: 0, tool: `rule:${fastRule.rule}`, ok: true }],
        orderData: null,
        draftOrder: state,
        image_url: null,
        image_urls: [],
      };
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

    // ─── PRE-LOOP DETERMINISTIC VISION SCAN ───
    let visionMatchContext = '';
    let base64ImagePayload = null;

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
                    const visual = p.visual_tags ? ` | ${p.visual_tags.slice(0, 100)}` : '';
                    return `${idx + 1}. id="${p.id}" | ${p.name} | ${currency}${p.price ?? 0} | in_stock=${(p.stock_status || 'in_stock') !== 'out_of_stock'} | img=${urls.length > 0} | sim=${score}${visual}`;
                  })
                  .join('\n')
              : 'No matching products.';

          visionMatchContext = `[PHOTO_MATCHES] Quality:${visionScan.isBlurry ? 'BLURRY' : 'CLEAR'} | Item:${visionScan.description}\n${matchesSummary}`;
        }

        const imgResp = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 8000 });
        const mimeType = (imgResp.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
        const b64 = Buffer.from(imgResp.data).toString('base64');
        base64ImagePayload = `data:${mimeType};base64,${b64}`;
      } catch (imgErr) {
        console.warn('[aiAgentService] Vision pre-scan/download warning:', imgErr.message);
      }
    }

    // ─── BUILD COMPACT 3-LAYER PROMPT (TARGET: 600-800 TOKENS) ───
    const layer2Tenant = buildLayer2TenantBlock(botConfig, fieldsConfig, storeProducts);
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

    // Compact rolling history (last 5 turns, capped at 220 chars each to protect TPM budget)
    if (Array.isArray(conversationHistory)) {
      const recentHistory = conversationHistory.slice(-5);
      for (const msg of recentHistory) {
        const role =
          msg.direction === 'incoming' || msg.sender === 'customer' || msg.role === 'user'
            ? 'user'
            : 'assistant';
        const textContent = String(msg.message || msg.content || '').trim().slice(0, 220);
        if (textContent) {
          messages.push({ role, content: textContent });
        }
      }
    }

    const userTextPrompt =
      cleanMsg || (imageUrl ? 'Identify this product from the photo and check availability.' : 'Hello');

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
      effectiveUserText = `${userTextPrompt}\n[Hint: Last offered="${singleSuggested.name}" (id="${singleSuggested.id}"). If affirming purchase, call update_cart now.]`;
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

    // ─── BOUNDED AUTONOMOUS AGENT LOOP WITH COMPLEXITY TIERING ───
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

      const tier = classifyTurnComplexity({
        customerMessage: cleanMsg,
        state,
        activePendingOrder,
        hasImage: Boolean(imageUrl),
        hasQuotedMedia: Boolean(repliedToMessage?.image_url),
        step,
      });

      const response = await routeAgentLlmCall({
        messages,
        tools: AGENT_TOOL_SCHEMAS,
        toolChoice: isFinalForcedStep ? 'none' : 'auto',
        isVision: useVisionThisStep,
        tier,
      });

      if (useVisionThisStep) {
        messages[userMessageIndex] = {
          role: 'user',
          content: `${userTextPrompt} [Photo analyzed in PHOTO_MATCHES]`,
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

    if (!finalReply || !finalReply.trim()) {
      const recovery = await routeAgentLlmCall({
        messages,
        tools: AGENT_TOOL_SCHEMAS,
        toolChoice: 'none',
        isVision: false,
        tier: 'small',
      });
      finalReply = recovery?.content || 'How can I help you today?';
    }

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
  const itemSummary = items.map((it) => `${it.quantity || 1}x ${it.product_title}`).join(', ');

  const selectedLang = LANGUAGES.find((l) => l.code === (botLanguage || 'auto'));
  const langRule =
    !selectedLang || selectedLang.code === 'auto'
      ? 'Mirror the exact language/script from the recent customer messages below.'
      : `Reply ONLY in ${selectedLang.name} (${selectedLang.native}).`;

  const historySnippet = (recentHistory || [])
    .slice(-4)
    .map((m) => `${m.sender === 'customer' ? 'Customer' : 'Store'}: ${String(m.content || '').slice(0, 120)}`)
    .join('\n');

  const systemPrompt = `Friendly store assistant sending 1 short follow-up (2 sentences max) for an abandoned cart.
${langRule}
Items: ${itemSummary}.
${stage === 'AWAITING_CONFIRMATION' ? `Summary ready (Total: ${currency}${grandTotal || subtotal + deliveryFee}); invite YES to confirm.` : 'Ask gently if they want to finish ordering.'}
No URLs or JSON.`;

  try {
    const resp = await routeAgentLlmCall({
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: historySnippet
            ? `Recent chat:\n${historySnippet}\nWrite the follow-up now.`
            : 'Write the follow-up now.',
        },
      ],
      tools: null,
      toolChoice: 'none',
      isVision: false,
      tier: 'small',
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
