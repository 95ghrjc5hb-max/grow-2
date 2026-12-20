// saas-backend/services/groqProvider.js

function parseModelEnv(envVal, defaults) {
  if (!envVal) return defaults;
  const list = String(envVal).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : defaults;
}

const SMALL_TEXT_MODELS = parseModelEnv(process.env.GROQ_SMALL_MODELS, [
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
]);

const LARGE_TEXT_MODELS = parseModelEnv(process.env.GROQ_LARGE_MODELS, [
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
]);

const VISION_MODELS = parseModelEnv(process.env.GROQ_VISION_MODELS, [
  'qwen/qwen3.8-27b',
]);

const AUDIO_MODEL = 'whisper-large-v3';

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const sec = Number.parseFloat(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  return null;
}

function parseToolArgsSafe(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  try {
    const parsed = JSON.parse(String(rawArgs));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function formatOpenAIMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.tool_call_id,
        name: m.name,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {}),
      };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      return {
        role: 'assistant',
        content: m.content && String(m.content).trim() ? m.content : null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments:
              typeof tc.arguments === 'string'
                ? tc.arguments
                : JSON.stringify(tc.arguments || {}),
          },
        })),
      };
    }
    return {
      role: m.role,
      content: m.content,
    };
  });
}

export async function callGroqChat({
  messages,
  apiKey,
  isVision = false,
  tools = null,
  toolChoice = 'auto',
  agentMode = false,
  tier = 'large',
}) {
  if (!apiKey) throw new Error('Groq API Key is missing.');
  const cleanKey = apiKey.trim().replace(/^["']|["']$/g, '');
  const modelList = isVision
    ? VISION_MODELS
    : tier === 'small'
      ? SMALL_TEXT_MODELS
      : LARGE_TEXT_MODELS;
  const useAgentMode = Boolean(agentMode || (Array.isArray(tools) && tools.length > 0));
  let lastError = null;

  for (const model of modelList) {
    try {
      const payload = {
        model,
        messages: formatOpenAIMessages(messages),
        temperature: 0.2,
        max_tokens: tier === 'small' ? 500 : 900,
      };

      if (useAgentMode) {
        if (Array.isArray(tools) && tools.length > 0) {
          payload.tools = tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
          payload.tool_choice = toolChoice || 'auto';
        }
      } else if (!isVision) {
        payload.response_format = { type: 'json_object' };
      }

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cleanKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      if (res.ok) {
        const data = await res.json();
        const msg = data.choices?.[0]?.message || {};

        if (!useAgentMode) {
          return msg.content;
        }

        const toolCalls = Array.isArray(msg.tool_calls)
          ? msg.tool_calls
              .filter((tc) => tc?.function?.name)
              .map((tc, idx) => ({
                id: tc.id || `groq_tc_${Date.now()}_${idx}`,
                name: tc.function.name,
                arguments: parseToolArgsSafe(tc.function.arguments),
              }))
          : [];

        return {
          content: typeof msg.content === 'string' ? msg.content.trim() : '',
          toolCalls,
          model,
          usage: {
            promptTokens: Number(data.usage?.prompt_tokens) || 0,
            completionTokens: Number(data.usage?.completion_tokens) || 0,
            totalTokens: Number(data.usage?.total_tokens) || 0,
          },
        };
      } else {
        const errText = await res.text();
        console.warn(`[GroqProvider] ${model} failed (${res.status}): ${errText.slice(0, 200)}`);
        const err = new Error(`Groq ${model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
        err.status = res.status;
        err.isRateLimit = res.status === 429;
        err.isAuthError = res.status === 401 || res.status === 403;
        err.retryAfterMs = parseRetryAfterMs(res.headers);
        lastError = err;

        // Fail fast on account-level 429 / 401 / 403 so router immediately rests & rotates account
        if (err.isRateLimit || err.isAuthError) {
          throw err;
        }
      }
    } catch (err) {
      if (err?.isRateLimit || err?.isAuthError) throw err;
      console.warn(`[GroqProvider] ${model} network error: ${err.message}`);
      lastError = err;
    }
  }

  throw lastError || new Error('All Groq models failed.');
}

const GROQ_AUDIO_KEYS = [
  process.env.GROQ_API_KEY_1,
  process.env.GROQ_API_KEY_2,
  process.env.GROQ_API_KEY_3,
  process.env.GROQ_API_KEY_4,
  process.env.GROQ_API_KEY_5,
  process.env.GROQ_API_KEY_6,
  process.env.GROQ_API_KEY,
]
  .filter(Boolean)
  .map((k) => k.trim().replace(/^["']|["']$/g, ''));
let audioKeyCursor = 0;

export async function transcribeAudioWithGroq(audioUrl, language = null, apiKey = null) {
  try {
    if (!audioUrl) return null;

    const response = await fetch(audioUrl, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`Audio fetch failed: ${response.statusText}`);

    const contentType = (response.headers.get('content-type') || 'audio/ogg').split(';')[0].trim().toLowerCase();
    let ext = 'ogg';
    let mime = 'audio/ogg';
    if (contentType.includes('mpeg') || contentType.includes('mp3') || audioUrl.endsWith('.mp3')) {
      ext = 'mp3';
      mime = 'audio/mpeg';
    } else if (contentType.includes('mp4') || contentType.includes('m4a') || audioUrl.endsWith('.m4a')) {
      ext = 'm4a';
      mime = 'audio/mp4';
    } else if (contentType.includes('webm') || audioUrl.endsWith('.webm')) {
      ext = 'webm';
      mime = 'audio/webm';
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const keysToTry = apiKey
      ? [apiKey.trim().replace(/^["']|["']$/g, '')]
      : GROQ_AUDIO_KEYS.length > 0
        ? [
            ...GROQ_AUDIO_KEYS.slice(audioKeyCursor % GROQ_AUDIO_KEYS.length),
            ...GROQ_AUDIO_KEYS.slice(0, audioKeyCursor % GROQ_AUDIO_KEYS.length),
          ]
        : [];
    audioKeyCursor++;

    if (keysToTry.length === 0) throw new Error('Groq API Key missing for audio.');

    for (const cleanKey of keysToTry) {
      const formData = new FormData();
      const blob = new Blob([buffer], { type: mime });
      formData.append('file', blob, `audio_input.${ext}`);
      formData.append('model', AUDIO_MODEL);

      if (language && typeof language === 'string' && language !== 'auto') {
        const isoLang = language.split('-')[0].trim().toLowerCase();
        if (isoLang.length === 2) {
          formData.append('language', isoLang);
        }
      }

      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cleanKey}` },
        body: formData,
        signal: AbortSignal.timeout(20000),
      });

      if (res.ok) {
        const data = await res.json();
        return data.text?.trim() || null;
      }

      const errText = await res.text();
      console.warn(`[GroqProvider Audio Warn] (${res.status}): ${errText.slice(0, 160)}`);
      if (res.status !== 429 && res.status < 500) break;
    }

    return null;
  } catch (err) {
    console.error('[GroqProvider Audio Error]:', err.message);
    return null;
  }
}
