// services/geminiProvider.js

const GEMINI_MODELS = [
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-1.5-flash"
];


function toGeminiResponseObject(rawContent) {
    if (rawContent && typeof rawContent === "object" && !Array.isArray(rawContent)) {
        return rawContent;
    }
    if (typeof rawContent === "string") {
        try {
            const parsed = JSON.parse(rawContent);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed;
            }
            return { result: parsed };
        } catch {
            return { result: rawContent };
        }
    }
    return { result: rawContent ?? null };
}

function buildGeminiContents(nonSystemMessages) {
    const contents = [];

    const pushTurn = (role, parts) => {
        if (!parts || parts.length === 0) return;
        const last = contents[contents.length - 1];
        if (last && last.role === role) {
            last.parts.push(...parts);
        } else {
            contents.push({ role, parts });
        }
    };

    for (const m of nonSystemMessages) {
        if (m.role === "tool") {
            pushTurn("user", [
                {
                    functionResponse: {
                        name: m.name,
                        response: toGeminiResponseObject(m.content),
                    },
                },
            ]);
            continue;
        }

        if (m.role === "assistant") {
            const parts = [];
            if (typeof m.content === "string" && m.content.trim()) {
                parts.push({ text: m.content });
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    if (tc?.name) {
                        parts.push({
                            functionCall: {
                                name: tc.name,
                                args:
                                    tc.arguments && typeof tc.arguments === "object"
                                        ? tc.arguments
                                        : {},
                            },
                        });
                    }
                }
            }
            pushTurn("model", parts);
            continue;
        }

        const parts = [];
        if (typeof m.content === "string" && m.content.trim()) {
            parts.push({ text: m.content });
        } else if (Array.isArray(m.content)) {
            for (const item of m.content) {
                if (item.type === "text" && item.text) {
                    parts.push({ text: item.text });
                } else if (item.type === "image_url" && item.image_url?.url) {
                    const match = item.image_url.url.match(/^data:(.+);base64,(.+)$/);
                    if (match) {
                        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
                    }
                }
            }
        }
        pushTurn("user", parts);
    }

    return contents;
}

export async function callGeminiChat({
    messages,
    apiKey,
    tools = null,
    toolChoice = "auto",
    agentMode = false,
}) {
    if (!apiKey) throw new Error("Gemini API Key is missing.");
    const cleanKey = apiKey.trim().replace(/^["']|["']$/g, '');
    const useAgentMode = Boolean(agentMode || (Array.isArray(tools) && tools.length > 0));

    const systemMsg = messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .filter(Boolean)
        .join("\n\n");
    const nonSystemMessages = messages.filter((m) => m.role !== "system");
    const contents = buildGeminiContents(nonSystemMessages);

    let lastError = null;

    for (const model of GEMINI_MODELS) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${cleanKey}`;
            const body = {
                systemInstruction: { parts: [{ text: systemMsg }] },
                contents,
                generationConfig: useAgentMode
                    ? { temperature: 0.2 }
                    : { responseMimeType: "application/json", temperature: 0.2 },
            };

          if (useAgentMode && Array.isArray(tools) && tools.length > 0) {
                body.tools = [
                    {
                        functionDeclarations: tools.map((t) => ({
                            name: t.name,
                            description: t.description,
                            parameters: t.parameters,
                        })),
                    },
                ];
                body.toolConfig = {
                    functionCallingConfig: {
                        mode: toolChoice === "none" ? "NONE" : "AUTO",
                    },
                };
            }

            const res = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15000),
            });

            if (res.ok) {
                const data = await res.json();
                const parts = data.candidates?.[0]?.content?.parts || [];

                if (!useAgentMode) {
                    const firstTextPart = parts.find((p) => !p.thought && typeof p.text === "string");
                    return firstTextPart?.text || parts[0]?.text || "";
                }

                const textChunks = parts
                    .filter((p) => !p.thought && typeof p.text === "string")
                    .map((p) => p.text.trim())
                    .filter(Boolean);

                const toolCalls = parts
                    .filter((p) => p.functionCall && p.functionCall.name)
                    .map((p, idx) => ({
                        id: `gemini_tc_${Date.now()}_${idx}`,
                        name: p.functionCall.name,
                        arguments:
                            p.functionCall.args && typeof p.functionCall.args === "object"
                                ? p.functionCall.args
                                : {},
                    }));

                return {
                    content: textChunks.join("\n").trim(),
                    toolCalls,
                    model,
                };
            } else {
                const errText = await res.text();
                console.warn(`[GeminiProvider] ${model} failed (${res.status}): ${errText}`);
                lastError = new Error(errText);
            }
        } catch (err) {
            console.warn(`[GeminiProvider] ${model} network error: ${err.message}`);
            lastError = err;
        }
    }

    throw lastError || new Error("All Gemini models failed.");
}