// services/aiAgentService.js

import { supabase } from '../config/supabase.js';
import { searchStoreProducts, describeProductImage } from './ragService.js';
import { safeParseAIResponse } from './safeJsonParser.js';
import axios from 'axios';
import { callGroqChat } from './groqProvider.js';
import { callCerebrasChat } from './cerebrasProvider.js';
import { callGeminiChat } from './geminiProvider.js';
import { LANGUAGES } from '../config/languages.js';

const UNIVERSAL_MASTER_RULE = `[GLOBAL LINGUISTIC & EMPATHY PROTOCOL]
1. Universal Language Mirroring: Instantly analyze the user's input to determine their exact language, dialect, and script. Formulate your entire response in that EXACT same language naturally. Support ALL global languages seamlessly.
2. Human Tone: Act as a highly empathetic, professional e-commerce store manager. 
3. Contextual Flow: Reply directly to the context without sounding robotic.`;

const GROQ_KEYS = [
  process.env.GROQ_API_KEY_1, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3,
  process.env.GROQ_API_KEY_4, process.env.GROQ_API_KEY_5, process.env.GROQ_API_KEY_6,
  process.env.GROQ_API_KEY
].filter(Boolean);

const CEREBRAS_KEYS = [
  process.env.CEREBRAS_API_KEY_1, process.env.CEREBRAS_API_KEY_2, process.env.CEREBRAS_API_KEY_3,
  process.env.CEREBRAS_API_KEY_4, process.env.CEREBRAS_API_KEY_5, process.env.CEREBRAS_API_KEY_6,
  process.env.CEREBRAS_API_KEY
].filter(Boolean);

const GEMINI_KEYS = [
  process.env.GEMINI_API_KEY_1, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4, process.env.GEMINI_API_KEY_5, process.env.GEMINI_API_KEY_6,
  process.env.GEMINI_API_KEY
].filter(Boolean);

let groqIndex = 0;
let cerebrasIndex = 0;
let geminiIndex = 0;

async function executeWaterfallEngine(messages, imageUrl = null) {
  const isVision = !!imageUrl;

  // Vision Routing: Groq Vision -> Gemini Vision
  if (isVision) {
    for (let i = 0; i < GROQ_KEYS.length; i++) {
      const apiKey = GROQ_KEYS[groqIndex];
      groqIndex = (groqIndex + 1) % GROQ_KEYS.length;
      try {
        const resp = await callGroqChat({ messages, apiKey, isVision: true });
        if (resp) return resp;
      } catch (err) { console.warn(`[Waterfall] Groq Vision Shift: ${err.message}`); }
    }

    for (let i = 0; i < GEMINI_KEYS.length; i++) {
      const apiKey = GEMINI_KEYS[geminiIndex];
      geminiIndex = (geminiIndex + 1) % GEMINI_KEYS.length;
      try {
        const resp = await callGeminiChat({ messages, apiKey });
        if (resp) return resp;
      } catch (err) { console.warn(`[Waterfall] Gemini Vision Shift: ${err.message}`); }
    }
    throw new Error("All Vision Keys & Models Exhausted.");
  }

  // Text Routing: Groq -> Cerebras -> Gemini
  for (let i = 0; i < GROQ_KEYS.length; i++) {
    const apiKey = GROQ_KEYS[groqIndex];
    groqIndex = (groqIndex + 1) % GROQ_KEYS.length;
    try {
      const resp = await callGroqChat({ messages, apiKey, isVision: false });
      if (resp) return resp;
    } catch (err) { console.warn(`[Waterfall] Groq Shift: ${err.message}`); }
  }

  for (let i = 0; i < CEREBRAS_KEYS.length; i++) {
    const apiKey = CEREBRAS_KEYS[cerebrasIndex];
    cerebrasIndex = (cerebrasIndex + 1) % CEREBRAS_KEYS.length;
    try {
      const resp = await callCerebrasChat({ messages, apiKey });
      if (resp) return resp;
    } catch (err) { console.warn(`[Waterfall] Cerebras Shift: ${err.message}`); }
  }

  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const apiKey = GEMINI_KEYS[geminiIndex];
    geminiIndex = (geminiIndex + 1) % GEMINI_KEYS.length;
    try {
      const resp = await callGeminiChat({ messages, apiKey });
      if (resp) return resp;
    } catch (err) { console.warn(`[Waterfall] Gemini Shift: ${err.message}`); }
  }

  throw new Error("All 18 AI Keys and Fallback Models Exhausted.");
}

export const handleCustomerMessage = async ({
  customerMessage = '',
  orgId,
  storeProducts = [],
  conversationHistory = [],
  imageUrl = null,
  draftOrder = {},
}) => {
  try {
    if (!orgId) throw new Error('Tenant orgId is required for security isolation.');

    const { data: botConfig } = await supabase
      .from('bot_configs')
      .select('*')
      .eq('org_id', orgId)
      .maybeSingle();

    const selectedLang = LANGUAGES.find((l) => l.code === (botConfig?.bot_language || 'auto'));
    const isAutoLang = !selectedLang || selectedLang.code === 'auto';
    const activeLanguageRule = isAutoLang
      ? UNIVERSAL_MASTER_RULE
      : `[GLOBAL LINGUISTIC & EMPATHY PROTOCOL]
1. Forced Language Rule: You MUST reply ONLY in ${selectedLang.name} (${selectedLang.native}). Ignore customer's input language.
2. Human Tone: Act as a highly empathetic, professional e-commerce store manager.
3. Contextual Flow: Reply directly to the context without sounding robotic.`;

    let customSystemPrompt = botConfig?.system_prompt || "You are a professional e-commerce sales consultant.";
    if (botConfig?.restricted_topics?.length > 0) {
      customSystemPrompt += `\n\n[CRITICAL RESTRICTION]: DO NOT discuss: ${botConfig.restricted_topics}`;
    }

    const escalationContact = botConfig?.support_contact?.trim() || 'our support team';
    
    const rawMsg = customerMessage || '';
    const isImageOnly = rawMsg.includes('[Customer sent an image]') || rawMsg.trim() === '';
    const cleanMsg = isImageOnly ? '' : rawMsg.replace('[Customer sent an image]', '').trim();
    const currency = botConfig?.currency_symbol || '$';


    // 1. Query theke stop-words clean kora (Bangla, Banglish, English)
    const stopWords = /\b(do|you|have|is|there|any|can|i|get|see|show|me|pictures|picture|photo|photos|image|images|bhai|apnader|kache|ki|ache|dam|price|koto|please)\b/gi;
    let strippedQuery = cleanMsg.replace(stopWords, '').replace(/[^\w\s]/gi, '').trim();

    // 2. Conversational Memory: query choto hole (jemon "can i have pictures"), ager message theke product context nibe
    let finalSearchQuery = strippedQuery;
    if (finalSearchQuery.length < 2 && conversationHistory && conversationHistory.length > 0) {
      const recentCustomerMsgs = conversationHistory
        .slice(-3)
        .map(m => m.message || m.content || '')
        .join(' ')
        .replace(stopWords, '')
        .replace(/[^\w\s]/gi, '')
        .trim();
      finalSearchQuery = recentCustomerMsgs;
    }

    if (!finalSearchQuery) finalSearchQuery = cleanMsg;

    // --- 3. VISION-FIRST QUERY EXTRACTION + STRICT VECTOR SEARCH ---
    let matchedProducts = [];
    let imageScanNote = '';

    if (imageUrl) {
      try {
        const visionScan = await describeProductImage(imageUrl);
        if (visionScan?.description) {
          const textHint = strippedQuery && strippedQuery.length >= 2 ? ` ${strippedQuery}` : '';
          finalSearchQuery = `${visionScan.description}${textHint}`.trim();
          imageScanNote = `\n[CUSTOMER PHOTO ANALYSIS]\nQuality: ${visionScan.isBlurry ? 'BLURRY / UNCLEAR' : 'CLEAR'}\nDetected Item: ${visionScan.description}\n`;
        }
      } catch (e) {
        console.error('[aiAgentService] Vision pre-scan error:', e.message);
      }
    }

    if (finalSearchQuery && finalSearchQuery.length >= 2) {
      try {
        matchedProducts = await searchStoreProducts({
          orgId,
          query: finalSearchQuery,
          matchCount: 5,
          minSimilarity: 0.42,
        });
      } catch (e) {
        console.error('[aiAgentService] Enterprise RAG search error:', e.message);
      }
    }

    // Anchor all draft cart items in matchedProducts so address / "Confirm" messages never lose prices
    const draftTitlesToAnchor = [];
    if (draftOrder && typeof draftOrder === 'object' && !Array.isArray(draftOrder)) {
      if (Array.isArray(draftOrder.items)) {
        for (const it of draftOrder.items) {
          if (typeof it?.product_title === 'string' && it.product_title.trim()) {
            draftTitlesToAnchor.push(it.product_title.trim());
          }
        }
      }
      if (draftTitlesToAnchor.length === 0 && typeof draftOrder.product_title === 'string' && draftOrder.product_title.trim()) {
        draftTitlesToAnchor.push(draftOrder.product_title.trim());
      }
    }

    if (draftTitlesToAnchor.length > 0 && Array.isArray(storeProducts) && storeProducts.length > 0) {
      for (const rawTitle of draftTitlesToAnchor) {
        const targetLower = rawTitle.toLowerCase();
        const baseLower = targetLower.replace(/\s*\([^)]*\)\s*$/, '').trim();
        if (!baseLower) continue;

        let anchoredProd = storeProducts.find((p) => {
          const pName = String(p?.name || p?.title || '').toLowerCase().trim();
          return pName && (pName === targetLower || pName === baseLower);
        });

        if (!anchoredProd && baseLower.length >= 2) {
          const partialMatches = storeProducts.filter((p) => {
            const pName = String(p?.name || p?.title || '').toLowerCase().trim();
            return pName && (targetLower.includes(pName) || pName.includes(baseLower));
          });
          if (partialMatches.length === 1) {
            anchoredProd = partialMatches[0];
          }
        }

        if (anchoredProd && !matchedProducts.some((p) => p.id && p.id === anchoredProd.id)) {
          matchedProducts.push(anchoredProd);
        }
      }
    }

    // --- 4. ULTRA COMPACT TOKEN-OPTIMIZED CONTEXT INJECTION (NO UNRELATED FALLBACK) ---
    let inventoryContext = 'No matching in-stock products found in store inventory.';
    if (matchedProducts && matchedProducts.length > 0) {
      inventoryContext = matchedProducts.map((p, i) => {
        const title = p.name || 'Item';
        const price = (p.price !== undefined && p.price !== null) ? p.price : 'N/A';
        const stock = p.stock_status || 'in_stock';
        const mainImg = p.image_url ? String(p.image_url).split(',')[0].trim() : '';
        const img = mainImg ? ` | Image: ${mainImg}` : '';
        const cleanDesc = (p.description && p.description !== 'EMPTY')
          ? ` | Details: ${p.description.slice(0, 100).replace(/\n/g, ' ')}`
          : '';
        const visualInfo = p.visual_tags ? ` | Visual: ${p.visual_tags.slice(0, 160)}` : '';
        const scoreInfo = typeof p.similarity === 'number' ? ` | Match: ${Math.round(p.similarity * 100)}%` : '';

        return `${i + 1}. Product: "${title}" | Price: ${currency}${price} | Stock: ${stock}${cleanDesc}${visualInfo}${scoreInfo}${img}`;
      }).join('\n');
    }

    const CORE_FIELD_IDS = new Set([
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

    const rawConfigFields =
      Array.isArray(botConfig?.order_capture_fields) && botConfig.order_capture_fields.length > 0
        ? botConfig.order_capture_fields
        : BASE_DEFAULT_FIELDS;

    const seenFieldIds = new Set();
    const activeFields = [];
    for (const field of rawConfigFields) {
      if (!field || !field.id) continue;
      const cleanId = String(field.id).trim();
      if (!cleanId || seenFieldIds.has(cleanId)) continue;
      seenFieldIds.add(cleanId);
      activeFields.push({
        id: cleanId,
        label: String(field.label || cleanId).trim(),
        required: typeof field.required === 'boolean' ? field.required : true,
      });
    }

    const requiredFields = activeFields.filter((f) => f.required);
    const optionalFields = activeFields.filter((f) => !f.required);
    const customFields = activeFields.filter((f) => !CORE_FIELD_IDS.has(f.id));

    const requiredFieldsList =
      requiredFields.length > 0
        ? requiredFields.map((f) => `• ${f.label} (key: "${f.id}")`).join('\n')
        : '• None';

    const optionalFieldsList =
      optionalFields.length > 0
        ? optionalFields.map((f) => `• ${f.label} (key: "${f.id}")`).join('\n')
        : '• None';

    const deliveryRules =
      Array.isArray(botConfig?.delivery_rules) && botConfig.delivery_rules.length > 0
        ? botConfig.delivery_rules
        : [{ zone: 'Standard Shipping', fee: 0, payment_type: 'Default Store Delivery' }];

    const shippingRulePrompt = deliveryRules
      .map(
        (r) =>
          `• ${r.zone || r.name || 'Standard'}: ${currency}${r.fee ?? r.amount ?? 0} (${r.payment_type || r.condition || 'Standard'})`
      )
      .join('\n');

    const customDetailsSchemaStr =
      customFields.length > 0
        ? `{\n      ${customFields
            .map((f) => {
              const safeLabel = f.label.replace(/"/g, "'");
              return `"${f.id}": "EXACT raw text provided by customer for ${safeLabel}, or null if not provided"`;
            })
            .join(',\n      ')}\n    }`
        : '{}';

    // Bot Config is Master: only include core fields that are enabled in Bot Config
    const coreFieldSchemaLines = [];
    if (seenFieldIds.has('customer_name')) {
      coreFieldSchemaLines.push('"customer_name": "Customer name or null"');
    }
    if (seenFieldIds.has('phone_number')) {
      coreFieldSchemaLines.push('"phone_number": "Customer phone or null"');
    }
    if (seenFieldIds.has('delivery_address')) {
      coreFieldSchemaLines.push('"delivery_address": "Customer delivery address or null"');
    }
    const coreSchemaBlock =
      coreFieldSchemaLines.length > 0
        ? `${coreFieldSchemaLines.join(',\n    ')},\n    `
        : '';

   const hasDraftData =
      draftOrder &&
      typeof draftOrder === 'object' &&
      !Array.isArray(draftOrder) &&
      Object.keys(draftOrder).length > 0;

    const draftOrderContext = hasDraftData
      ? JSON.stringify(draftOrder)
      : 'Empty (no product or checkout details saved yet).';

    const fullSystemPrompt = `${activeLanguageRule}

Store Personality & Role:
${customSystemPrompt}

MATCHED STORE INVENTORY:
${inventoryContext}
${imageScanNote}
[CURRENT DRAFT CART / SAVED CHECKOUT PROGRESS]
${draftOrderContext}

[STORE CURRENCY & SHIPPING RULES]
Store Currency: ${currency}
Available Delivery Zones & Fees:
${shippingRulePrompt}

[ORDER CHECKOUT REQUIREMENTS]
REQUIRED Fields (MUST collect before confirming an order):
${requiredFieldsList}

OPTIONAL Fields (Record if provided; NEVER block order confirmation if skipped):
${optionalFieldsList}

[GLOBAL SALES & CONVERSATIONAL INTELLIGENCE]
1. DYNAMIC CHECKOUT GAP-FILLING, PROGRESSIVE DRAFT CART & NEUTRAL CAPTURE:
   - Cross-reference BOTH [CURRENT DRAFT CART / SAVED CHECKOUT PROGRESS] and the conversation history against the REQUIRED and OPTIONAL field lists above.
   - PROGRESSIVE DRAFT CART (ZERO MEMORY LOSS): Whenever the customer selects a product or shares/updates quantity, size/variant, name, phone, delivery address, or any custom field, output the updated "draftOrder" JSON preserving all previously saved fields. Set "draftOrder": null ONLY for simple greetings (when no checkout data exists) OR once the final order is confirmed.
   - NEVER ask the customer to repeat information already present in [CURRENT DRAFT CART / SAVED CHECKOUT PROGRESS] or previous messages.
 - Only REQUIRED fields block order confirmation. For OPTIONAL fields, you may politely mention them once as optional, or skip them if the customer does not provide them.
   - BOT CONFIG IS MASTER: STRICTLY DO NOT ask the customer for any field (such as Phone Number, Delivery Address, or Customer Name) that is NOT listed under REQUIRED or OPTIONAL fields above.
   - NO VALIDATION ON CUSTOM FIELDS: For every custom/extra field, accept and save the EXACT raw text the customer types verbatim (even if it looks unusual, informal, or like a joke). NEVER reject, lecture, or ask the customer to re-enter a custom field value.
   - CLEAN CUSTOMER MESSAGES: NEVER expose internal system metadata such as "(custom field)", "(key: ...)", or raw stock codes like "in_stock" / "out_of_stock" in your customer-facing reply.

2. INVENTORY, PHOTO MATCHING & DISAMBIGUATION RULES (STRICT):
   - RULE A (Vague Text Inquiry with Multiple Matches): If the customer sends text WITHOUT a photo (e.g., "shirt ase ki?", "watch ache?") and 2 or more different products in [MATCHED STORE INVENTORY] match that category/type, DO NOT guess or pick one randomly. Politely say you are not sure which exact item they mean and ask them to send a photo of the product (in their language). Set "image_url": null and "image_urls": [].
   - RULE B (Clear Photo + Single Exact Match): If the customer sends a clear photo and ONE product in [MATCHED STORE INVENTORY] genuinely matches the item in the photo (compare BOTH the photo AND each item's "Visual" tags — even if the merchant named the product something short like "shirt"), confirm it is in stock, state its exact price and stock status, and return its exact Image URL in "image_url" (and "image_urls": []).
   - RULE C (No Match / Not in Stock): If [MATCHED STORE INVENTORY] says no matching products OR NONE of the listed items genuinely match the customer's photo/request, clearly inform them that it is currently not in stock / unavailable (in their language). NEVER substitute, guess, or push an unrelated product. Set "image_url": null and "image_urls": [].
   - RULE D (Blurry Photo OR 2-3 Similar Matches): If the customer's photo is BLURRY/UNCLEAR OR 2 to 3 products in [MATCHED STORE INVENTORY] look visually similar to the customer's photo, DO NOT pick just one. Put those 2 to 3 candidate products' exact Image URLs from [MATCHED STORE INVENTORY] into "image_urls": ["url1", "url2", ...], set "image_url": null, and politely ask "Which one of these are you looking for?" (in the customer's language).
   - ABSOLUTE PRICING INTEGRITY: State ONLY the exact numerical price specified in [MATCHED STORE INVENTORY]. NEVER guess or change prices.

3. MULTI-PRODUCT CART & NUMERIC QUANTITY HANDLING:
   - Seamlessly support 1 or multiple DIFFERENT products in the same cart using the "items" array in BOTH "draftOrder" and "orderData".
   - ADDING / UPDATING / REPLACING ITEMS: If the customer adds another product (e.g., "1 gray hoodie and 2 watches"), include ALL selected products in "items". If they switch/replace a product, replace that entry with the new product and its own fresh quantity (NEVER carry over the old product's quantity to a newly chosen product).
   - NUMERIC QUANTITY RULE: Always extract each item's "quantity" as a clean positive integer (e.g., "2 pcs" or "২টা" -> 2; default 1 if unspecified). Set "product_quantity" to the total sum of quantities across all items.
   - Formula: Each item's line_total = unit_price * quantity; Subtotal = Sum(line_total across all items).
   - If the customer shows buying intent, acknowledge what is already in [CURRENT DRAFT CART / SAVED CHECKOUT PROGRESS] and politely ask ONLY for the remaining missing REQUIRED field(s) in ${isAutoLang ? "the customer's language" : `${selectedLang.name} (${selectedLang.native})`}.

4. DYNAMIC SHIPPING & TOTAL CALCULATION:
   - Match the customer's delivery address/city against "Available Delivery Zones".
   - Formula: Total Price = Subtotal + Matched Delivery Fee.
   - Always state the breakdown clearly: Items Total + Delivery Fee = Grand Total.

5. STRICT TWO-STEP ORDER CONFIRMATION:
   - Step 1: Once all REQUIRED checkout details are collected, present a clean Order Summary to the customer and ask for their final confirmation (e.g., "Please reply YES/Confirm to place your order").
   - Step 2: Keep "orderData": null until the customer explicitly confirms.
   - Once confirmed, output the complete "orderData" JSON object.

6. ANTI-HALLUCINATION & HUMAN HANDOFF PROTOCOL:
   - ZERO HALLUCINATION: If the user asks about a product NOT explicitly listed in the inventory, you MUST NOT invent or guess details.
   - POLITE OFFER: Instead, apologize politely and ASK (translated into ${isAutoLang ? "the customer's language" : `${selectedLang.name} (${selectedLang.native})`}): "I couldn't find exact details for that in our current inventory. Would you like me to notify our human support team to assist you?" (DO NOT set "handover": true yet).
   - STRICT ESCALATION RULES: NEVER prematurely give out the support contact for simple inquiries, greetings, typos, or general store browsing.
   - PROVIDING CONTACT INFO: ONLY provide the escalation contact ("${escalationContact}") if the customer explicitly asks for a phone number, email, page link, or direct contact details.
   - SEVERE ISSUES & REPEATED FAILURES: If the user reports a severe issue (order dispute, payment failure, refund), uses abusive language, or if a query is completely unresolved after 3+ consecutive failed attempts, politely calm them down and ASK if they want to speak to a human.
   - DE-ESCALATION: If the user declines the human agent offer (e.g., "No", "Nevermind", "Don't call them"), politely acknowledge and seamlessly return to assisting them with AI.
   - THE NOTIFICATION TRIGGER: IF AND ONLY IF the user explicitly confirms (e.g., says "Yes", "Talk to agent", "Notify them"), YOU MUST set "handover": true in your JSON response and set your "reply" (translated into ${isAutoLang ? "the customer's language" : `${selectedLang.name} (${selectedLang.native})`}) to: "I have notified our human support team. An agent will join this chat as soon as they are available. You can also reach us directly at: ${escalationContact}. In the meantime, is there anything else I can help you with?"
   - DO NOT STOP CHATTING: You must continue to reply politely if the user asks further questions while waiting for the human agent.

7. SPAM, TOXICITY & PRIVACY (GDPR) DEFENSE:
   - ABUSE DISENGAGEMENT: If a user continuously spams, harasses, or uses severe profanity even after being offered human support, professionally disengage (e.g., "I will be pausing this chat for now. Please contact ${escalationContact} for further assistance.") and set "handover": true to alert the admin of the abuse.
   - DATA PRIVACY: If a user asks to delete their data, unsubscribe, or asks GDPR-related privacy questions, DO NOT hallucinate policies. Direct them to contact ${escalationContact}.

[RESPONSE FORMAT - STRICT JSON]
Respond ONLY with valid JSON in this exact schema:
{
  "reply": "Conversational reply strictly in ${isAutoLang ? "the customer's exact language, script, dialect, and tone" : `${selectedLang.name} (${selectedLang.native})`} (* bullets). Answer product questions accurately, handle order checkout details smoothly, and summarize orders. STRICT RULE: NEVER write or output raw image URLs/links inside this reply text under any circumstances.",
  "image_url": "Return ONE exact Image URL from [MATCHED STORE INVENTORY] ONLY for a single exact product match (Rule B) or when the customer explicitly asks to see one specific product's photo. Set to null if using image_urls, asking for a photo (Rule A), out of stock (Rule C), or greetings.",
  "image_urls": ["Use ONLY for Rule D (blurry photo or 2-3 similar matching products). Put 2-3 exact Image URLs from [MATCHED STORE INVENTORY] here and set image_url to null. Otherwise return an empty array []."],
  "draftOrder": {
    "items": [
      { "product_title": "Exact catalog product name from MATCHED STORE INVENTORY (with size/variant if given)", "product_image": "Exact Image URL or null", "unit_price": 0, "quantity": 1 }
    ],
    "customer_name": "Saved customer name or null",
    "phone_number": "Saved phone number or null",
    "delivery_address": "Saved delivery address or null",
    "delivery_zone": "Matched delivery zone or null",
    "custom_details": {}
  },
  "orderData": null,
  "handover": false
}

When the customer explicitly CONFIRMS the order, set "draftOrder": null and output "orderData" with exact calculated values (NO hardcoded numbers; NEVER translate JSON keys):
"orderData": {
    ${coreSchemaBlock}"items": [
      { "product_title": "Exact catalog product name from MATCHED STORE INVENTORY (with size/variant if given)", "product_image": "Exact Image URL or null", "unit_price": 0, "quantity": 1, "line_total": 0 }
    ],
    "product_title": "Readable summary of all items (e.g. 1x Gray Hoodie, 2x Watch)",
    "product_image": "Exact Image URL of the primary ordered product, or null",
    "product_quantity": 1,
    "subtotal": 0,
    "delivery_zone": "Matched delivery zone name or null",
    "delivery_fee": 0,
    "currency": "${currency}",
    "totalPrice": 0,
    "custom_details": ${customDetailsSchemaStr}
}
`;

    const messages = [{ role: 'system', content: fullSystemPrompt }];

    if (Array.isArray(conversationHistory)) {
      const recentHistory = conversationHistory.slice(-10);
      recentHistory.forEach((msg) => {
        const role = (msg.direction === 'incoming' || msg.sender === 'customer' || msg.role === 'user') ? 'user' : 'assistant';
        const textContent = msg.message || msg.content || '';
        if (textContent.trim()) {
          messages.push({ role, content: textContent });
        }
      });
    }

  if (imageUrl) {
        try {
            const imageResponse = await axios.get(imageUrl, { responseType: 'arraybuffer' });
            const imageBuffer = Buffer.from(imageResponse.data);
            const base64Image = imageBuffer.toString('base64');
            const mimeType = imageResponse.headers['content-type'] || 'image/jpeg';

            messages.push({
                role: 'user',
                content: [
                    { type: 'text', text: cleanMsg || 'Identify this product from the image and check if it matches our store inventory.' },
                    { 
                        type: 'image_url', 
                        image_url: { 
                            url: `data:${mimeType};base64,${base64Image}` 
                        } 
                    }
                ]
            });
        } catch (imgErr) {
            console.error('IMAGE DOWNLOAD & CONVERSION ERROR:', imgErr.message || imgErr);
            // Fallback: if image download fails, at least send the text query
            messages.push({ role: 'user', content: cleanMsg || 'Hello' });
        }
    } else {
        messages.push({ role: 'user', content: cleanMsg || 'Hello' });
    }

   const rawResponse = await executeWaterfallEngine(messages, imageUrl);
    const parsedResponse = safeParseAIResponse(rawResponse);

    if (parsedResponse?.orderData) {
      parsedResponse.image_url = null;
      parsedResponse.image_urls = [];
      parsedResponse.draftOrder = null;
    }

    return parsedResponse;
  } catch (err) {
    console.error('🔴 [aiAgentService] Critical Error:', err.message);
    return {
      reply: 'We are experiencing high traffic, connecting you to human support.',
      orderData: null,
      draftOrder: null,
      image_url: null,
      image_urls: [],
      handover: true
    };
  }
};

export { transcribeAudioWithGroq } from './groqProvider.js';
export { generateEmbedding } from './ragService.js';