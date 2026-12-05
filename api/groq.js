// Vercel serverless proxy for Groq API
// Keeps GROQ_API_KEY server-side, never exposed in the APK/bundle.
// Only forwards a whitelisted, size-capped subset of the request.

import { setCors, rateLimit, clampNumber } from './_lib/guard.js';

const ALLOWED_MODELS = new Set(['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
const MAX_MESSAGES = 20;
const MAX_CHARS_PER_MESSAGE = 4000;
const MAX_TOTAL_CHARS = 12000;
const MAX_TOKENS = 800;

export default async function handler(req, res) {
  setCors(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!rateLimit(req, res, { key: 'groq', limit: 20, windowMs: 60_000 })) return;

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'AI service not configured' });

  const body = req.body || {};
  const model = typeof body.model === 'string' && ALLOWED_MODELS.has(body.model) ? body.model : null;
  if (!model) return res.status(400).json({ error: 'Model not allowed' });

  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    return res.status(400).json({ error: 'Invalid messages' });
  }
  let total = 0;
  const messages = [];
  for (const m of body.messages) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string') {
      return res.status(400).json({ error: 'Invalid message' });
    }
    const content = m.content.slice(0, MAX_CHARS_PER_MESSAGE);
    total += content.length;
    messages.push({ role: m.role, content });
  }
  if (total > MAX_TOTAL_CHARS) return res.status(413).json({ error: 'Input too large' });

  const payload = {
    model,
    messages,
    max_tokens: clampNumber(body.max_tokens, 1, MAX_TOKENS, 500),
    temperature: clampNumber(body.temperature, 0, 2, 0.7),
    top_p: clampNumber(body.top_p, 0, 1, 1),
    stream: false
  };

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    return res.status(response.status).json(data);
  } catch {
    return res.status(500).json({ error: 'Internal server error' });
  }
}
