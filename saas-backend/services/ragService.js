// saas-backend/services/ragService.js
import crypto from 'node:crypto';
import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { redisConnection } from '../config/queue.js';
import {
  routeVisionDescribe,
  isProviderKeyResting,
  markProviderKeyCooldown,
} from './llmRouter.js';

const GEMINI_KEYS = [
  process.env.GEMINI_API_KEY_1,
  process.env.GEMINI_API_KEY_2,
  process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4,
  process.env.GEMINI_API_KEY_5,
  process.env.GEMINI_API_KEY_6,
  process.env.GEMINI_API_KEY,
  ...(process.env.GEMINI_API_KEYS ? String(process.env.GEMINI_API_KEYS).split(',') : []),
]
  .filter(Boolean)
  .map((k) => k.trim().replace(/^["']|["']$/g, ''))
  .filter((k, idx, arr) => k.length > 0 && arr.indexOf(k) === idx);

let keyIndex = 0;

const EMBEDDING_CACHE_TTL_SEC = 86400; // 24h (pure text -> vector mapping never goes stale)

/**
 * 1. Generate 768-dimension multilingual vector embedding using Google Gemini
 * - Redis-cached for identical normalized queries (saves 40-60% embedding load during ad bursts)
 * - Per-key 429 cooldown via shared llmRouter state
 */
export async function generateEmbedding(text, { skipCache = false } = {}) {
  if (!text || typeof text !== 'string' || !text.trim()) return null;
  if (!GEMINI_KEYS || GEMINI_KEYS.length === 0) return null;

  const normalized = text.trim().slice(0, 2048);
  const cacheKey =
    !skipCache && normalized.length <= 240
      ? `cache:emb:${crypto.createHash('sha256').update(normalized.toLowerCase()).digest('hex').slice(0, 32)}`
      : null;

  if (cacheKey) {
    try {
      const cachedRaw = await redisConnection.get(cacheKey);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw);
        if (Array.isArray(parsed) && parsed.length === 768) {
          return parsed;
        }
      }
    } catch {}
  }

  const targetEndpoints = [
    { version: 'v1beta', model: 'gemini-embedding-2' },
    { version: 'v1beta', model: 'gemini-embedding-2-preview' },
    { version: 'v1beta', model: 'gemini-embedding-001' },
  ];

  for (let attempt = 0; attempt < GEMINI_KEYS.length; attempt++) {
    const apiKey = GEMINI_KEYS[keyIndex];
    const currentIdx = keyIndex + 1;
    keyIndex = (keyIndex + 1) % GEMINI_KEYS.length;

    const embKeyId = `emb_${currentIdx}`;
    if (await isProviderKeyResting('gemini_emb', embKeyId)) {
      continue;
    }

    for (const ep of targetEndpoints) {
      try {
        const url = `https://generativelanguage.googleapis.com/${ep.version}/models/${ep.model}:embedContent?key=${apiKey}`;

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${ep.model}`,
            content: { parts: [{ text: normalized }] },
            outputDimensionality: 768,
          }),
          signal: AbortSignal.timeout(5000),
        });

        if (res.ok) {
          const data = await res.json();
          const vector = data.embedding?.values;

          if (Array.isArray(vector) && vector.length === 768) {
            if (cacheKey) {
              redisConnection
                .set(cacheKey, JSON.stringify(vector), 'EX', EMBEDDING_CACHE_TTL_SEC)
                .catch(() => {});
            }
            return vector;
          } else if (Array.isArray(vector)) {
            console.warn(`[ragService] Dimension mismatch: got ${vector.length}, expected 768`);
            continue;
          }
        } else {
          const errBody = await res.text();
          if (res.status === 404) {
            continue;
          }
          if (res.status === 429) {
            await markProviderKeyCooldown('gemini_emb', embKeyId, 25000, 'emb_429');
            break;
          }
          if (res.status === 401 || res.status === 403) {
            await markProviderKeyCooldown('gemini_emb', embKeyId, 300000, `emb_${res.status}`);
            break;
          }
          console.warn(`[ragService] Gemini Key #${currentIdx} HTTP ${res.status}: ${errBody.slice(0, 160)}`);
          break;
        }
      } catch (err) {
        console.warn(`[ragService] Key #${currentIdx} network error: ${err.message}`);
        break;
      }
    }
  }

  console.error('[ragService CRITICAL] All Gemini embedding keys exhausted or timed out.');
  return null;
}

function extractFirstImageUrl(rawImageUrl) {
  if (!rawImageUrl || typeof rawImageUrl !== 'string') return null;
  const first = rawImageUrl
    .split(',')
    .map((u) => u.trim())
    .find((u) => u.startsWith('http'));
  return first || null;
}

/**
 * 1.5 Describe a product or customer photo into concise visual search tags
 */
export async function describeProductImage(imageUrl) {
  const cleanUrl = extractFirstImageUrl(imageUrl);
  if (!cleanUrl) return null;

  try {
    const imgRes = await axios.get(cleanUrl, {
      responseType: 'arraybuffer',
      timeout: 8000,
    });
    const base64Image = Buffer.from(imgRes.data).toString('base64');
    const mimeType = (imgRes.headers['content-type'] || 'image/jpeg').split(';')[0].trim();

    const messages = [
      {
        role: 'system',
        content:
          'E-commerce visual indexer. Focus ONLY on the main physical product (ignore background). Output exactly one line:\nQUALITY: CLEAR or BLURRY | ITEM: <category, item type, color, pattern, fit/style, material, notable details in 15-25 English words>.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze this product image for catalog matching.' },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Image}` } },
        ],
      },
    ];

    const raw = await routeVisionDescribe(messages);
    if (!raw || !raw.trim()) return null;

    const cleaned = raw.replace(/\s+/g, ' ').trim();
    const isBlurry = /QUALITY\s*:\s*BLURRY/i.test(cleaned);
    const itemMatch = cleaned.match(/ITEM\s*:\s*(.+)$/i);
    const description = (itemMatch ? itemMatch[1] : cleaned).trim().slice(0, 350);

    return { isBlurry, description };
  } catch (err) {
    console.warn('[ragService] describeProductImage failed:', err.message);
    return null;
  }
}

export function buildProductEmbeddingText(product) {
  const parts = [];
  const name = product.name?.trim() || product.title?.trim();
  if (name) parts.push(`Product: ${name}`);

  if (product.description && product.description !== 'EMPTY' && product.description.trim()) {
    const cleanDesc = product.description.replace(/<[^>]*>?/gm, '').trim();
    if (cleanDesc) parts.push(`Description: ${cleanDesc.slice(0, 500)}`);
  }

  if (product.visual_tags && product.visual_tags.trim()) {
    parts.push(`Visual Appearance: ${product.visual_tags.trim().slice(0, 350)}`);
  }

  if (product.price !== undefined && product.price !== null) {
    parts.push(`Price: ${product.price}`);
  }

  if (product.stock_status) {
    parts.push(`Status: ${product.stock_status}`);
  }

  return parts.join('. ');
}

/**
 * 3. Auto Generate & Update embedding + visual_tags for a single product
 */
export async function embedAndSaveProduct(productId, productData) {
  try {
    let visualTags = productData.visual_tags?.trim() || null;

    if (!visualTags && productData.image_url) {
      const vision = await describeProductImage(productData.image_url);
      if (vision?.description) {
        visualTags = vision.description;
      }
    }

    const textToEmbed = buildProductEmbeddingText({
      ...productData,
      visual_tags: visualTags,
    });
    const embedding = await generateEmbedding(textToEmbed, { skipCache: true });
    if (!embedding) return false;

    const updatePayload = {
      embedding,
      updated_at: new Date().toISOString(),
    };
    if (visualTags) {
      updatePayload.visual_tags = visualTags;
    }

    const { error } = await supabase
      .from('products')
      .update(updatePayload)
      .eq('id', productId);

    if (error) throw error;
    return true;
  } catch (err) {
    console.error('[ragService] embedAndSaveProduct error:', err.message);
    return false;
  }
}

/**
 * 4. Enterprise Strict Vector Search
 */
export async function searchStoreProducts({ orgId, query, matchCount = 5, minSimilarity = 0.42 }) {
  if (!query || typeof query !== 'string' || !query.trim() || !orgId) return [];

  try {
    const queryEmbedding = await generateEmbedding(query);
    if (!queryEmbedding || !Array.isArray(queryEmbedding)) return [];

    const { data: matchedProducts, error } = await supabase.rpc('match_products_enterprise', {
      query_text: query.trim(),
      query_embedding: queryEmbedding,
      target_org_id: orgId,
      match_count: matchCount,
    });

    if (error) {
      console.error('[ragService] RPC match error:', error.message);
      return [];
    }

    const filtered = (matchedProducts || []).filter(
      (p) => typeof p.similarity !== 'number' || p.similarity >= minSimilarity
    );

    if (filtered.length === 0) return [];

    const ids = filtered.map((p) => p.id).filter(Boolean);
    const { data: tagRows } = await supabase
      .from('products')
      .select('id, visual_tags')
      .eq('org_id', orgId)
      .in('id', ids);

    const tagMap = new Map((tagRows || []).map((r) => [r.id, r.visual_tags || '']));

    return filtered.map((p) => ({
      ...p,
      visual_tags: tagMap.get(p.id) || '',
    }));
  } catch (err) {
    console.error('[ragService] searchStoreProducts unexpected error:', err.message);
    return [];
  }
}
