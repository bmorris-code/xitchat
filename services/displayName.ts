// One place for how people are named, so nobody shows up as "@anon".
//
// - Your own handle: what you set (/nick or profile), else `user<first 6 of key>`.
// - Someone else: the name you saved for them as a contact, else the handle
//   they announce, else `@user<first 6 of their key>`.

import { contactPolicy } from './contactPolicy';

const PLACEHOLDERS = new Set(['', 'anon', 'symbolic', 'anonymous', 'peer', 'user']);

const clean = (h: unknown) => String(h ?? '').trim().replace(/^@+/, '').replace(/[^\w.-]/g, '').slice(0, 32);

export function defaultHandleFor(pubkey: string): string {
  const pk = String(pubkey || '').toLowerCase();
  return /^[0-9a-f]{6}/.test(pk) ? `user${pk.slice(0, 6)}` : 'user';
}

/** My handle without '@' (never a placeholder when the key is known). */
export function myHandleRaw(): string {
  let stored = '';
  try { stored = clean(localStorage.getItem('xitchat_handle')); } catch { /* no storage */ }
  if (stored && !PLACEHOLDERS.has(stored.toLowerCase())) return stored;
  let pk = '';
  try { pk = localStorage.getItem('xitchat_pubkey') || ''; } catch { /* no storage */ }
  return defaultHandleFor(pk);
}

/** Display handle ("@name") for another user. */
export function displayHandle(pubkey: string, claimed?: string): string {
  const label = contactPolicy.contactLabel(pubkey);
  if (label) return label.startsWith('@') ? label : `@${label}`;
  const c = clean(claimed);
  if (c && !PLACEHOLDERS.has(c.toLowerCase())) return `@${c}`;
  return `@${defaultHandleFor(pubkey)}`;
}
