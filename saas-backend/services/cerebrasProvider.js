// saas-backend/services/cerebrasProvider.js

function parseModelEnv(envVal, defaults) {
  if (!envVal) return defaults;
  const list = String(envVal).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : defaults;
}

const SMALL_CEREBRAS_MODELS = parseModelEnv(process.env.CEREBRAS_SMALL_MODELS, [
  'qwen-3.8-27b',
  'gemma-4-31b',
  'gpt-oss-120b',
]);

const LARGE_CEREBRAS_MODELS = parseModelEnv(process.env.CEREBRAS_LARGE_MODELS, [
  'gpt-oss-120b',
  'qwen-3.8-27b',
  'gemma-4-31b',
]);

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

function formatCerebrasMessages(messages) {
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
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    };
  });
}

export async function callCerebrasChat({
  messages,
  apiKey,
  tools = null,
  toolChoice = 'auto',
  agentMode = false,
  tier = 'large',
}) {
  if (!apiKey) throw new Error('Cerebras API Key is missing.');
  const cleanKey = apiKey.trim().replace(/^["']|["']$/g, '');
  const modelList = tier === 'small' ? SMALL_CEREBRAS_MODELS : LARGE_CEREBRAS_MODELS;
  const useAgentMode = Boolean(agentMode || (Array.isArray(tools) && tools.length > 0));
  let lastError = null;

  for (const model of modelList) {
    try {
      const payload = {
        model,
        messages: formatCerebrasMessages(messages),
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
      } else {
        payload.response_format = { type: 'json_object' };
      }

      const res = await fetch('https://api.cerebras.ai/v1/chat/completions', {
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
                id: tc.id || `cerebras_tc_${Date.now()}_${idx}`,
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
        console.warn(`[CerebrasProvider] ${model} failed (${res.status}): ${errText.slice(0, 200)}`);
        const err = new Error(`Cerebras ${model} HTTP ${res.status}: ${errText.slice(0, 200)}`);
        err.status = res.status;
        err.isRateLimit = res.status === 429;
        err.isAuthError = res.status === 401 || res.status === 403;
        err.retryAfterMs = parseRetryAfterMs(res.headers);
        lastError = err;

        if (err.isRateLimit || err.isAuthError) {
          throw err;
        }
      }
    } catch (err) {
      if (err?.isRateLimit || err?.isAuthError) throw err;
      console.warn(`[CerebrasProvider] ${model} network error: ${err.message}`);
      lastError = err;
    }
  }

  throw lastError || new Error('All Cerebras models failed.');
}
