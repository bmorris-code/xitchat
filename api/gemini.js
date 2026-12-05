// Vercel serverless proxy for Google Gemini API
// Keeps GEMINI_API_KEY server-side, never exposed in the APK/bundle.

import { setCors, rateLimit, clampNumber } from './_lib/guard.js';

const ALLOWED_MODELS = new Set(['gemini-1.5-flash-001', 'gemini-2.0-flash', 'gemini-2.5-flash']);
const MODEL_PATTERN = /^[a-z0-9.\-]+$/;
const MAX_INPUT_CHARS = 8000;
const MAX_SYSTEM_CHARS = 4000;
const MAX_OUTPUT_TOKENS = 1024;

export default async function handler(req, res) {
  setCors(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!rateLimit(req, res, { key: 'gemini', limit: 20, windowMs: 60_000 })) return;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'AI service not configured' });

  const { model, contents, systemInstruction, temperature, topP, responseMimeType, responseSchema } = req.body || {};

  // The model name is placed in the URL path: validate strictly.
  if (typeof model !== 'string' || !MODEL_PATTERN.test(model) || !ALLOWED_MODELS.has(model)) {
    return res.status(400).json({ error: 'Model not allowed' });
  }
  if (typeof contents !== 'string' || contents.length === 0 || contents.length > MAX_INPUT_CHARS) {
    return res.status(400).json({ error: 'Invalid or too large input' });
  }
  if (systemInstruction !== undefined && (typeof systemInstruction !== 'string' || systemInstruction.length > MAX_SYSTEM_CHARS)) {
    return res.status(400).json({ error: 'Invalid system instruction' });
  }
  if (responseMimeType !== undefined && responseMimeType !== 'application/json' && responseMimeType !== 'text/plain') {
    return res.status(400).json({ error: 'Invalid response type' });
  }
  if (responseSchema !== undefined && JSON.stringify(responseSchema).length > 4000) {
    return res.status(400).json({ error: 'Schema too large' });
  }

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = {
      contents: [{ parts: [{ text: contents }] }],
      generationConfig: {
        temperature: clampNumber(temperature, 0, 2, 0.7),
        topP: clampNumber(topP, 0, 1, 0.95),
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        ...(responseMimeType ? { responseMimeType } : {}),
        ...(responseSchema ? { responseSchema } : {})
      },
      ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {})
    };

    const response = await fetch(url, {
      method: 'POST',
      // Key in a header, not the query string, so it never lands in URL logs.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    return res.status(response.status).json(data);
  } catch {
    return res.status(500).json({ error: 'Internal server error' });
  }
}
