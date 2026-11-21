// services/groqProvider.js

const TEXT_MODELS = [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3.8-27b"
];

const VISION_MODELS = [
    "qwen/qwen3.8-27b"
];

const AUDIO_MODEL = "whisper-large-v3";

export async function callGroqChat({ messages, apiKey, isVision = false }) {
    if (!apiKey) throw new Error("Groq API Key is missing.");
    const cleanKey = apiKey.trim().replace(/^["']|["']$/g, '');
    const modelList = isVision ? VISION_MODELS : TEXT_MODELS;
    let lastError = null;

    for (const model of modelList) {
        try {
            const payload = {
                model,
                messages: messages.map(m => ({
                    role: m.role,
                    content: m.content
                })),
                temperature: 0.2,
                max_tokens: 1000
            };

            if (!isVision) {
                payload.response_format = { type: "json_object" };
            }

            const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${cleanKey}`, // ব্যাকটিক (``) ফিক্সড
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(payload)
            });

            if (res.ok) {
                const data = await res.json();
                return data.choices?.[0]?.message?.content;
            } else {
                const errText = await res.text();
                console.warn(`[GroqProvider] ${model} failed (${res.status}): ${errText}`);
                lastError = new Error(errText);
            }
        } catch (err) {
            console.warn(`[GroqProvider] ${model} network error: ${err.message}`);
            lastError = err;
        }
    }

    throw lastError || new Error("All Groq models failed.");
}

export async function transcribeAudioWithGroq(audioUrl, language = null, apiKey = null) {
    try {
        if (!audioUrl) return null;
        const rawKey = apiKey || process.env.GROQ_API_KEY_1 || process.env.GROQ_API_KEY || "";
        const cleanKey = rawKey.trim().replace(/^["']|["']$/g, '');
        if (!cleanKey) throw new Error("Groq API Key missing for audio.");

        const response = await fetch(audioUrl);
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

        const formData = new FormData();
        const blob = new Blob([buffer], { type: mime });
        formData.append('file', blob, `audio_input.${ext}`);
        formData.append('model', AUDIO_MODEL);

        // International Auto-Detect: Only pass ISO-639-1 language code if a specific language is selected (not 'auto')
        if (language && typeof language === 'string' && language !== 'auto') {
            const isoLang = language.split('-')[0].trim().toLowerCase();
            if (isoLang.length === 2) {
                formData.append('language', isoLang);
            }
        }

        const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${cleanKey}` },
            body: formData
        });

        if (res.ok) {
            const data = await res.json();
            return data.text?.trim() || null;
        } else {
            const errText = await res.text();
            console.warn(`[GroqProvider Audio Warn] (${res.status}): ${errText}`);
        }
        return null;
        
    } catch (err) {
        console.error('[GroqProvider Audio Error]:', err.message);
        return null;
    }
}