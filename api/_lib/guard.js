// Shared guards for the Vercel API functions.
// Not matched by the `api/*.js` function glob, so it is bundled, not deployed as a route.

export const ALLOWED_ORIGINS = [
  'https://xitchat.vercel.app',
  'https://localhost',        // Capacitor Android
  'capacitor://localhost',    // Capacitor iOS
  'http://localhost:5173',    // local dev
  'http://localhost:4173',
];

export function setCors(req, res, methods) {
  const origin = req.headers.origin || '';
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  res.setHeader('Access-Control-Allow-Origin', allowed);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/**
 * Best-effort in-memory rate limit per client IP. CORS does NOT protect these
 * endpoints (curl ignores it), so every function must rate-limit.
 *
 * Limitation: memory is per serverless instance and resets on cold start, so
 * this slows abuse but does not stop a determined attacker. For production use
 * a shared store, e.g. Upstash Redis (@upstash/ratelimit) or Vercel KV, keyed
 * by IP and by install id.
 */
const buckets = new Map();

export function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '');
  return (fwd.split(',')[0] || req.socket?.remoteAddress || 'unknown').trim();
}

export function rateLimit(req, res, { key, limit, windowMs }) {
  const id = `${key}:${clientIp(req)}`;
  const now = Date.now();
  const recent = (buckets.get(id) || []).filter(t => now - t < windowMs);
  if (recent.length >= limit) {
    res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
    res.status(429).json({ error: 'Too many requests' });
    return false;
  }
  recent.push(now);
  buckets.set(id, recent);
  if (buckets.size > 10000) buckets.clear(); // crude memory cap
  return true;
}

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
