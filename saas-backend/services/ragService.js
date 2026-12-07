import axios from 'axios';
import { supabase } from '../config/supabase.js';
import { callGroqChat } from './groqProvider.js';
import { callGeminiChat } from './geminiProvider.js';

const GROQ_VISION_KEYS = [
  process.env.GROQ_API_KEY_1,
  process.env.GROQ_API_KEY_2,
  process.env.GROQ_API_KEY_3,
  process.env.GROQ_API_KEY_4,
  process.env.GROQ_API_KEY_5,
  process.env.GROQ_API_KEY_6,
  process.env.GROQ_API_KEY,
]
  .filter(Boolean)
  .map(k => k.trim().replace(/^["']|["']$/g, ''))
  .filter(k => k.length > 0);

let groqVisionIndex = 0;

// Gemini API keys rotation with pre-sanitization (from .env)
const GEMINI_KEYS = [
  process.env.GEMINI_API_KEY_1,
  process.env.GEMINI_API_KEY_2,
  process.env.GEMINI_API_KEY_3,
  process.env.GEMINI_API_KEY_4,
  process.env.GEMINI_API_KEY_5,
  process.env.GEMINI_API_KEY_6,
  process.env.GEMINI_API_KEY,
]
  .filter(Boolean)
  .map(k => k.trim().replace(/^["']|["']$/g, ''))
  .filter(k => k.length > 0);

let keyIndex = 0;

/**
 * 1. Generate 768-dimension multilingual vector embedding using Google Gemini
 * Auto-rotates across the pool with 5-second enterprise network timeout.
 */
// 1. Generate 768-dimension multilingual vector embedding using Google Gemini
// Auto-rotates keys with automatic v1/v1beta and model fallback (Zero 404 error)
export async function generateEmbedding(text) {
  if (!text || typeof text !== 'string' || !text.trim()) return null;
  if (!GEMINI_KEYS || GEMINI_KEYS.length === 0) return null;

  // PERFECT MAPPING: Using exact model names found in your live API check
  const targetEndpoints = [
    { version: 'v1beta', model: 'gemini-embedding-2' },
    { version: 'v1beta', model: 'gemini-embedding-2-preview' },
    { version: 'v1beta', model: 'gemini-embedding-001' }
  ];

  for (let attempt = 0; attempt < GEMINI_KEYS.length; attempt++) {
    const apiKey = GEMINI_KEYS[keyIndex];
    const currentIdx = keyIndex + 1;
    keyIndex = (keyIndex + 1) % GEMINI_KEYS.length;

    for (const ep of targetEndpoints) {
      try {
        const url = `https://generativelanguage.googleapis.com/${ep.version}/models/${ep.model}:embedContent?key=${apiKey}`;

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${ep.model}`,
            content: { parts: [{ text: text.trim().slice(0, 2048) }] },
            // FORCED DIMENSION: Protects Supabase pgvector from crashing
            outputDimensionality: 768
          }),
          signal: AbortSignal.timeout(5000)
        });

        if (res.ok) {
          const data = await res.json();
          const vector = data.embedding?.values;
          
          // Strict 768-dimension check restored
          if (Array.isArray(vector) && vector.length === 768) {
            return vector; // 100% Success!
          } else if (Array.isArray(vector)) {
            console.warn(`[ragService] Dimension mismatch: got ${vector.length}, expected 768`);
            continue; 
          }
        } else {
          const errBody = await res.text();
          if (res.status === 404) {
            console.warn(`[ragService] Fallback: ${ep.model} not found on ${ep.version}`);
            continue; 
          }
          console.warn(`[ragService] Gemini Key #${currentIdx} HTTP ${res.status}: ${errBody}`);
          break; 
        }
      } catch (err) {
        console.warn(`[ragService] Key #${currentIdx} network error: ${err.message}`);
        break; // Network errors break the inner loop to try the next API key
      }
    }
  }
  
  console.error('[ragService CRITICAL] All Gemini embedding keys exhausted or timed out.');
  return null;
}
/**
 * 2. Helper to build clean semantic representation for a product
 * Strips 'EMPTY' keywords and HTML tags to prevent embedding contamination.
 */
/**
 * Extract first usable HTTP image URL (supports comma-separated URLs)
 */
function extractFirstImageUrl(rawImageUrl) {
  if (!rawImageUrl || typeof rawImageUrl !== 'string') return null;
  const first = rawImageUrl
    .split(',')
    .map(u => u.trim())
    .find(u => u.startsWith('http'));
  return first || null;
}

/**
 * 1.5 Describe a product or customer photo into concise visual search tags
 * Returns: { isBlurry: boolean, description: string } or null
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
          'You are an e-commerce visual catalog indexer. Focus ONLY on the main physical product/garment/item shown (ignore background scenery). Output exactly one line in this format:\nQUALITY: CLEAR or BLURRY | ITEM: <product category, specific item type, color, pattern, fit/style, material, notable visual details in 15-30 concise English words>.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze this product image for catalog matching.' },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Image}` } },
        ],
      },
    ];

    let raw = null;

    for (let i = 0; i < GROQ_VISION_KEYS.length; i++) {
      const apiKey = GROQ_VISION_KEYS[groqVisionIndex];
      groqVisionIndex = (groqVisionIndex + 1) % GROQ_VISION_KEYS.length;
      try {
        raw = await callGroqChat({ messages, apiKey, isVision: true });
        if (raw && raw.trim()) break;
      } catch (err) {
        console.warn(`[ragService] Groq Vision shift: ${err.message}`);
      }
    }

    if (!raw) {
      for (let i = 0; i < GEMINI_KEYS.length; i++) {
        const apiKey = GEMINI_KEYS[keyIndex];
        keyIndex = (keyIndex + 1) % GEMINI_KEYS.length;
        try {
          raw = await callGeminiChat({ messages, apiKey });
          if (raw && raw.trim()) break;
        } catch (err) {
          console.warn(`[ragService] Gemini Vision shift: ${err.message}`);
        }
      }
    }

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

  // Ignore 'EMPTY' strings from Shopify sync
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
 * Direct vector array injection with updated_at timestamp.
 */
export async function embedAndSaveProduct(productId, productData) {
  try {
    let visualTags = productData.visual_tags?.trim() || null;

    // Auto-Vision Indexing: scan product image so visual queries match even short names like "shirt"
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
    const embedding = await generateEmbedding(textToEmbed);
    if (!embedding) return false;

    const updatePayload = {
      embedding: embedding,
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
 * 4. Enterprise Strict Vector Search (NO unrelated random fallback)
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
      p => typeof p.similarity !== 'number' || p.similarity >= minSimilarity
    );

    if (filtered.length === 0) return [];

    // Attach visual_tags so AI can verify visual matches against short product names
    const ids = filtered.map(p => p.id).filter(Boolean);
    const { data: tagRows } = await supabase
      .from('products')
      .select('id, visual_tags')
      .eq('org_id', orgId)
      .in('id', ids);

    const tagMap = new Map((tagRows || []).map(r => [r.id, r.visual_tags || '']));

    return filtered.map(p => ({
      ...p,
      visual_tags: tagMap.get(p.id) || '',
    }));
  } catch (err) {
    console.error('[ragService] searchStoreProducts unexpected error:', err.message);
    return [];
  }
}