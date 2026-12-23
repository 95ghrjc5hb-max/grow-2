// saas-backend/services/llmRouter.js
import crypto from 'node:crypto';
import { redisConnection } from '../config/queue.js';
import { callGroqChat } from './groqProvider.js';
import { callCerebrasChat } from './cerebrasProvider.js';
import { callGeminiChat } from './geminiProvider.js';

// ─── 1. ACCOUNT POOL LOADER (supports KEY_1..N, KEY, and comma-separated KEYS) ───

function parseKeyPool(provider, indexedPrefix, singleVar, csvVar) {
  const rawList = [];
  for (let i = 1; i <= 20; i++) {
    if (process.env[`${indexedPrefix}_${i}`]) {
      rawList.push(process.env[`${indexedPrefix}_${i}`]);
    }
  }
  if (process.env[csvVar]) {
    for (const part of String(process.env[csvVar]).split(',')) {
      if (part.trim()) rawList.push(part.trim());
    }
  }
  if (process.env[singleVar]) {
    rawList.push(process.env[singleVar]);
  }

  const seen = new Set();
  const accounts = [];
  for (const raw of rawList) {
    const clean = String(raw).trim().replace(/^["']|["']$/g, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const idHash = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 10);
    accounts.push({
      id: `${provider}_${accounts.length + 1}_${idHash}`,
      provider,
      apiKey: clean,
    });
  }
  return accounts;
}

const PROVIDER_POOLS = {
  groq: parseKeyPool('groq', 'GROQ_API_KEY', 'GROQ_API_KEY', 'GROQ_API_KEYS'),
  cerebras: parseKeyPool('cerebras', 'CEREBRAS_API_KEY', 'CEREBRAS_API_KEY', 'CEREBRAS_API_KEYS'),
  gemini: parseKeyPool('gemini', 'GEMINI_API_KEY', 'GEMINI_API_KEY', 'GEMINI_API_KEYS'),
};

const rrCursor = { groq: 0, cerebras: 0, gemini: 0 };

// Soft per-account RPM/TPM ceilings (0 = rely purely on 429 cooldown)
const ACCOUNT_LIMITS = {
  groq: {
    rpm: Number.parseInt(process.env.GROQ_ACCOUNT_RPM || '0', 10) || 0,
    tpm: Number.parseInt(process.env.GROQ_ACCOUNT_TPM || '0', 10) || 0,
  },
  cerebras: {
    rpm: Number.parseInt(process.env.CEREBRAS_ACCOUNT_RPM || '0', 10) || 0,
    tpm: Number.parseInt(process.env.CEREBRAS_ACCOUNT_TPM || '0', 10) || 0,
  },
  gemini: {
    rpm: Number.parseInt(process.env.GEMINI_ACCOUNT_RPM || '0', 10) || 0,
    tpm: Number.parseInt(process.env.GEMINI_ACCOUNT_TPM || '0', 10) || 0,
  },
};

const DEFAULT_429_COOLDOWN_MS = Math.max(
  Number.parseInt(process.env.LLM_429_COOLDOWN_MS || '25000', 10) || 25000,
  3000
);

const localCooldownUntil = new Map();

function getMinuteBucket() {
  return Math.floor(Date.now() / 60000);
}

export function estimateMessagesTokens(messages = []) {
  let chars = 0;
  for (const m of messages) {
    if (!m) continue;
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === 'text' && part.text) chars += part.text.length;
        else if (part?.type === 'image_url') chars += 1000;
      }
    }
    if (Array.isArray(m.tool_calls)) {
      chars += JSON.stringify(m.tool_calls).length;
    }
  }
  return Math.max(Math.ceil(chars / 4), 50);
}

// ─── 2. DISTRIBUTED REDIS COOLDOWN + RPM/TPM ACCOUNTING ───

export async function isProviderKeyResting(provider, keyIdentifier) {
  const mapKey = `${provider}:${keyIdentifier}`;
  const localExp = localCooldownUntil.get(mapKey);
  if (localExp && Date.now() < localExp) return true;
  if (localExp && Date.now() >= localExp) localCooldownUntil.delete(mapKey);

  try {
    const ttlMs = await redisConnection.pttl(`llm:cool:{${provider}}:${keyIdentifier}`);
    if (ttlMs > 0) {
      localCooldownUntil.set(mapKey, Date.now() + ttlMs);
      return true;
    }
  } catch {}
  return false;
}

export async function markProviderKeyCooldown(
  provider,
  keyIdentifier,
  cooldownMs = DEFAULT_429_COOLDOWN_MS,
  reason = '429'
) {
  const safeMs = Math.min(Math.max(Number(cooldownMs) || DEFAULT_429_COOLDOWN_MS, 2000), 300000);
  const mapKey = `${provider}:${keyIdentifier}`;
  localCooldownUntil.set(mapKey, Date.now() + safeMs);

  console.warn(
    `[LLM ROUTER COOLDOWN] Resting ${provider} account (${keyIdentifier}) for ${Math.round(safeMs / 1000)}s (${reason})`
  );

  try {
    await redisConnection.set(`llm:cool:{${provider}}:${keyIdentifier}`, reason, 'PX', safeMs);
  } catch {}
}

async function isAccountWithinQuota(account, estimatedTokens) {
  if (await isProviderKeyResting(account.provider, account.id)) {
    return false;
  }

  const limits = ACCOUNT_LIMITS[account.provider];
  if (!limits || (limits.rpm <= 0 && limits.tpm <= 0)) {
    return true;
  }

  const bucket = getMinuteBucket();
  const rpmKey = `llm:rpm:{${account.provider}}:${account.id}:${bucket}`;
  const tpmKey = `llm:tpm:{${account.provider}}:${account.id}:${bucket}`;

  try {
    const [rawRpm, rawTpm] = await redisConnection.mget(rpmKey, tpmKey);
    const curRpm = Number(rawRpm || 0);
    const curTpm = Number(rawTpm || 0);

    if (limits.rpm > 0 && curRpm >= limits.rpm) return false;
    if (limits.tpm > 0 && curTpm + estimatedTokens > limits.tpm) return false;
  } catch {}

  return true;
}

async function recordAccountUsage(account, totalTokens) {
  const bucket = getMinuteBucket();
  const rpmKey = `llm:rpm:{${account.provider}}:${account.id}:${bucket}`;
  const tpmKey = `llm:tpm:{${account.provider}}:${account.id}:${bucket}`;
  const tokens = Math.max(Number(totalTokens) || 0, 1);

  try {
    const pipe = redisConnection.pipeline();
    pipe.incr(rpmKey);
    pipe.expire(rpmKey, 75);
    pipe.incrby(tpmKey, tokens);
    pipe.expire(tpmKey, 75);
    await pipe.exec();
  } catch {}
}

function getOrderedAccounts(provider) {
  const pool = PROVIDER_POOLS[provider] || [];
  if (pool.length <= 1) return pool;
  const start = rrCursor[provider] % pool.length;
  rrCursor[provider] = (rrCursor[provider] + 1) % pool.length;
  return [...pool.slice(start), ...pool.slice(0, start)];
}

// ─── 3. RULE-FIRST FAST-PATH (100% International / Zero Regional Hardcoding) ───

const EN_GREETING_RE =
  /^(?:hi+|hello+|hey+|good\s*(?:morning|afternoon|evening)|greetings)[!.,\s👋🙏😊]*$/i;
const EN_THANKS_RE = /^(?:thanks|thank\s*you|thx|ty|tysm|appreciate\s*it)[!.,\s🙏😊👍]*$/i;
const EN_DELIVERY_ONLY_RE =
  /^(?:what(?:'s| is)?\s*(?:the\s*)?)?(?:delivery|shipping)\s*(?:charge|fee|cost|rate|price)s?[?!.\s]*$/i;

export function tryRuleBasedFastReply({
  customerMessage = '',
  botConfig = {},
  state = {},
  activePendingOrder = null,
  imageUrl = null,
  repliedToMessage = null,
}) {
  // Never bypass LLM if media, quoted reply, active cart, or pending order exists
  if (imageUrl || repliedToMessage || activePendingOrder) return null;
  if (state?.stage && state.stage !== 'IDLE') return null;
  if (Array.isArray(state?.items) && state.items.length > 0) return null;

  const text = String(customerMessage || '').trim();
  if (!text || text.length > 55) return null;

  // Respect merchant forced language strictly; only fire English fast-path when bot_language is auto or en
  const botLang = String(botConfig?.bot_language || 'auto').trim().toLowerCase();
  if (botLang !== 'auto' && botLang !== 'en') return null;

   if (EN_GREETING_RE.test(text)) {
    return {
      reply: 'Hello! Which product would you like to order? Please share the exact product name or a photo.',
      rule: 'greeting_en',
    };
  }


  if (EN_THANKS_RE.test(text)) {
    return {
      reply: "You're welcome! Let me know if you need anything else.",
      rule: 'thanks_en',
    };
  }

  if (EN_DELIVERY_ONLY_RE.test(text)) {
    const rules = Array.isArray(botConfig?.delivery_rules) ? botConfig.delivery_rules : [];
    if (rules.length > 0) {
      const currency = botConfig?.currency_symbol || '$';
      const lines = rules.map((r) => {
        const zone = r.zone || r.name || r.label || r.area || r.location || r.title || 'Standard';
        const fee = r.fee ?? r.amount ?? r.charge ?? r.cost ?? r.price ?? 0;
        return `• ${zone}: ${currency}${fee}`;
      });
      return {
        reply: `Here are our delivery charges:\n${lines.join('\n')}\n\nLet me know which product you'd like to order!`,
        rule: 'delivery_faq_en',
      };
    }
  }

  return null;
}

// ─── 4. COMPLEXITY CLASSIFIER (SMALL MODEL vs LARGE MODEL — LANGUAGE-AGNOSTIC) ───

const COMPLEX_INTENT_RE =
  /(?:refund|return|exchange|complain|cancel|damaged|broken|wrong\s*item|human|agent|manager|address|phone|confirm|order\s*#|ord-)/i;

export function classifyTurnComplexity({
  customerMessage = '',
  state = {},
  activePendingOrder = null,
  hasImage = false,
  hasQuotedMedia = false,
  step = 0,
}) {
  // Always use Large model for vision, active checkout, pending order edits, or multi-step tool follow-ups
  if (hasImage || hasQuotedMedia) return 'large';
  if (state?.stage === 'COLLECTING' || state?.stage === 'AWAITING_CONFIRMATION') return 'large';
  if (Array.isArray(state?.items) && state.items.length > 0) return 'large';
  if (activePendingOrder) return 'large';
  if (step > 0) return 'large';

  const msg = String(customerMessage || '').trim();
  if (msg.length > 90) return 'large';
  if (COMPLEX_INTENT_RE.test(msg)) return 'large';
    // Checkout details sent right after product discovery (commas/digits) -> Large model for accurate update_cart
  if (
    state?.stage === 'DISCOVERY' &&
    Array.isArray(state?.last_suggested_products) &&
    state.last_suggested_products.length > 0 &&
    /,|\p{Nd}/u.test(msg)
  ) {
    return 'large';
  }
  // Any international phone-number-like sequence (Unicode digits) or multi-line address -> Large model
  if (/\p{Nd}{7,}/u.test(msg) || msg.includes('\n')) return 'large';

  return 'small';

}

// ─── 5. SMART AGENT WATERFALL ROUTER (GROQ -> CEREBRAS -> GEMINI WITH 429 COOLDOWN) ───

export async function routeAgentLlmCall({
  messages,
  tools = null,
  toolChoice = 'auto',
  isVision = false,
  tier = 'large',
}) {
  const estimatedTokens = estimateMessagesTokens(messages);
  const providerOrder = isVision ? ['groq', 'gemini'] : ['groq', 'cerebras', 'gemini'];
  const errors = [];

  for (const provider of providerOrder) {
    const accounts = getOrderedAccounts(provider);
    if (accounts.length === 0) continue;

    for (const account of accounts) {
      const available = await isAccountWithinQuota(account, estimatedTokens);
      if (!available) continue;

      try {
        let resp = null;
        if (provider === 'groq') {
          resp = await callGroqChat({
            messages,
            apiKey: account.apiKey,
            isVision,
            tools,
            toolChoice,
            agentMode: true,
            tier,
          });
        } else if (provider === 'cerebras') {
          resp = await callCerebrasChat({
            messages,
            apiKey: account.apiKey,
            tools,
            toolChoice,
            agentMode: true,
            tier,
          });
        } else if (provider === 'gemini') {
          resp = await callGeminiChat({
            messages,
            apiKey: account.apiKey,
            tools,
            toolChoice,
            agentMode: true,
            tier,
          });
        }

        if (resp && (resp.content || resp.toolCalls?.length > 0)) {
          const usedTokens = resp.usage?.totalTokens || estimatedTokens + 150;
          recordAccountUsage(account, usedTokens).catch(() => {});
          return {
            ...resp,
            provider,
            accountId: account.id,
            tier,
            tokensUsed: usedTokens,
          };
        }
      } catch (err) {
        const msg = err?.message || 'Unknown error';
        errors.push(`${provider}(${account.id}): ${msg.slice(0, 120)}`);

        if (
          err?.isRateLimit ||
          err?.status === 429 ||
          /\b429\b|rate.?limit|quota|too many requests/i.test(msg)
        ) {
          await markProviderKeyCooldown(
            provider,
            account.id,
            err?.retryAfterMs || DEFAULT_429_COOLDOWN_MS,
            '429_rate_limit'
          );
        } else if (err?.isAuthError || err?.status === 401 || err?.status === 403) {
          await markProviderKeyCooldown(provider, account.id, 300000, `auth_${err?.status}`);
        } else {
          console.warn(
            `[LLM ROUTER SHIFT] ${provider} (${account.id}) tier=${tier}: ${msg.slice(0, 160)}`
          );
        }
      }
    }
  }

  throw new Error(
    `All LLM accounts exhausted (tier=${tier}, vision=${isVision}). Last errors: ${errors.slice(-3).join(' | ')}`
  );
}

/**
 * Vision image-description helper using the same account pool + 429 cooldown protection
 */
export async function routeVisionDescribe(messages) {
  const estimatedTokens = estimateMessagesTokens(messages);

  for (const provider of ['groq', 'gemini']) {
    const accounts = getOrderedAccounts(provider);
    for (const account of accounts) {
      if (!(await isAccountWithinQuota(account, estimatedTokens))) continue;
      try {
        const raw =
          provider === 'groq'
            ? await callGroqChat({ messages, apiKey: account.apiKey, isVision: true, agentMode: false })
            : await callGeminiChat({ messages, apiKey: account.apiKey, agentMode: false });

        if (raw && typeof raw === 'string' && raw.trim()) {
          recordAccountUsage(account, estimatedTokens + 100).catch(() => {});
          return raw;
        }
      } catch (err) {
        const msg = err?.message || '';
        if (err?.isRateLimit || err?.status === 429 || /\b429\b|rate.?limit/i.test(msg)) {
          await markProviderKeyCooldown(
            provider,
            account.id,
            err?.retryAfterMs || DEFAULT_429_COOLDOWN_MS,
            'vision_429'
          );
        }
      }
    }
  }
  return null;
}

/**
 * Snapshot for /health observability
 */
export function getLlmRouterHealth() {
  const now = Date.now();
  const summary = {};
  for (const provider of ['groq', 'cerebras', 'gemini']) {
    const pool = PROVIDER_POOLS[provider] || [];
    let resting = 0;
    for (const acc of pool) {
      const exp = localCooldownUntil.get(`${provider}:${acc.id}`);
      if (exp && now < exp) resting++;
    }
    summary[provider] = {
      totalAccounts: pool.length,
      healthyAccounts: Math.max(pool.length - resting, 0),
      restingAccounts: resting,
      rpmLimit: ACCOUNT_LIMITS[provider].rpm || 'auto',
      tpmLimit: ACCOUNT_LIMITS[provider].tpm || 'auto',
    };
  }
  return summary;
}
