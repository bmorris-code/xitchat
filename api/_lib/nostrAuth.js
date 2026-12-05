// NIP-98 style HTTP auth: the client proves it holds the Nostr key it claims
// by signing a short-lived kind 27235 event bound to this URL and method.
// Header: `Authorization: Nostr <base64(JSON event)>`.

import { verifyEvent } from 'nostr-tools/pure';

export const HTTP_AUTH_KIND = 27235;
const MAX_SKEW_SEC = 60;
const seenIds = new Map(); // id -> expiry (ms); best-effort replay guard per instance

function remember(id, now) {
  for (const [k, exp] of seenIds) if (exp < now) seenIds.delete(k);
  if (seenIds.has(id)) return false;
  seenIds.set(id, now + 2 * MAX_SKEW_SEC * 1000);
  return true;
}

/**
 * @returns {{ ok: true, pubkey: string } | { ok: false, error: string }}
 */
export function verifyNostrAuth(header, { pubkey, method, pathname, now = Date.now(), verify = verifyEvent }) {
  if (typeof header !== 'string' || !header.startsWith('Nostr ')) {
    return { ok: false, error: 'Missing Nostr authorization' };
  }
  let ev;
  try {
    ev = JSON.parse(Buffer.from(header.slice(6).trim(), 'base64').toString('utf8'));
  } catch {
    return { ok: false, error: 'Malformed Nostr authorization' };
  }
  if (!ev || ev.kind !== HTTP_AUTH_KIND || !Array.isArray(ev.tags)) return { ok: false, error: 'Wrong auth event kind' };
  if (String(ev.pubkey || '').toLowerCase() !== pubkey) return { ok: false, error: 'Auth key does not match clientId' };
  const age = Math.abs(Math.floor(now / 1000) - Number(ev.created_at));
  if (!Number.isFinite(age) || age > MAX_SKEW_SEC) return { ok: false, error: 'Auth event expired' };
  const tag = (n) => ev.tags.find(t => Array.isArray(t) && t[0] === n)?.[1];
  if (String(tag('method') || '').toUpperCase() !== method) return { ok: false, error: 'Auth method mismatch' };
  let urlPath = '';
  try { urlPath = new URL(String(tag('u') || '')).pathname; } catch { /* invalid */ }
  if (urlPath !== pathname) return { ok: false, error: 'Auth URL mismatch' };
  if (!verify(ev)) return { ok: false, error: 'Bad auth signature' };
  if (!remember(ev.id, now)) return { ok: false, error: 'Auth event already used' };
  return { ok: true, pubkey };
}
