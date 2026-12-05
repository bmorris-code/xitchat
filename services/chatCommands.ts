// Slash commands for the chat input (IRC / BitChat style).
//
// Pure, dependency-free parsing and resolution so it can be unit-tested
// without the app. Commands are NEVER sent as messages; the chat window turns
// them into local actions (or, for /me, into a normal message).

export type ChatCommandName =
  | 'help' | 'join' | 'msg' | 'nick' | 'block' | 'who' | 'clear' | 'me' | 'mute' | 'unmute';

export interface ChatCommand {
  name: ChatCommandName;
  args: string[];
  /** Everything after the command word, untrimmed of inner spaces (for /me and /msg bodies). */
  rest: string;
}

export type ParsedInput =
  | { kind: 'command'; command: ChatCommand }
  | { kind: 'unknown'; name: string }
  | { kind: 'text' };

export interface CommandSpec {
  name: ChatCommandName;
  usage: string;
  summary: string;
  where: 'any' | 'dm' | 'room';
}

export const COMMANDS: CommandSpec[] = [
  { name: 'help', usage: '/help', summary: 'list commands', where: 'any' },
  { name: 'join', usage: '/join #room', summary: 'join or create a public named room', where: 'any' },
  { name: 'msg', usage: '/msg @contact text', summary: 'private message a saved contact, npub or key', where: 'any' },
  { name: 'nick', usage: '/nick name', summary: 'change your display name', where: 'any' },
  { name: 'me', usage: '/me action', summary: 'send an action, e.g. /me waves', where: 'any' },
  { name: 'who', usage: '/who', summary: 'list recent people in this room', where: 'room' },
  { name: 'mute', usage: '/mute @name', summary: 'hide someone in rooms (only for you)', where: 'room' },
  { name: 'unmute', usage: '/unmute @name', summary: 'show a muted person again', where: 'room' },
  { name: 'block', usage: '/block', summary: 'block the person in this private chat', where: 'dm' },
  { name: 'clear', usage: '/clear', summary: 'clear this chat on this device', where: 'any' }
];

const ALIASES: Record<string, ChatCommandName> = {
  h: 'help', '?': 'help', j: 'join', m: 'msg', w: 'who', n: 'nick', query: 'msg'
};

export function parseChatInput(input: string): ParsedInput {
  const text = String(input || '');
  const trimmed = text.trim();
  // "//text" escapes a literal leading slash; a lone "/" is just text.
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed === '/') return { kind: 'text' };
  const match = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return { kind: 'text' };
  const word = match[1].toLowerCase();
  const rest = (match[2] || '').trim();
  const name = (COMMANDS.find(c => c.name === word)?.name || ALIASES[word]) as ChatCommandName | undefined;
  if (!name) return { kind: 'unknown', name: word };
  return { kind: 'command', command: { name, args: rest ? rest.split(/\s+/) : [], rest } };
}

/** For "//text" inputs: the text to send with one leading slash removed. */
export function unescapeSlash(input: string): string {
  const t = String(input || '');
  return t.trimStart().startsWith('//') ? t.trimStart().slice(1) : t;
}

/** Commands whose name starts with the typed prefix, for the hint popover. */
export function commandSuggestions(input: string, where: 'dm' | 'room' | 'bot'): CommandSpec[] {
  const t = String(input || '').trimStart();
  if (!t.startsWith('/') || t.startsWith('//') || /\s/.test(t)) return [];
  const prefix = t.slice(1).toLowerCase();
  return COMMANDS.filter(c =>
    c.name.startsWith(prefix) && (c.where === 'any' || c.where === where)
  );
}

export function helpText(where: 'dm' | 'room' | 'bot'): string {
  const lines = COMMANDS
    .filter(c => c.where === 'any' || c.where === where)
    .map(c => `${c.usage.padEnd(20)} ${c.summary}`);
  return ['commands:', ...lines, 'start with // to send a message that begins with /'].join('\n');
}

/** Room ids for /join: "#Joburg Cafe" -> "room-joburg-cafe". Empty/invalid -> null. */
export function roomIdFromName(arg: string): string | null {
  const slug = String(arg || '')
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug ? `room-${slug}` : null;
}

export interface SavedContact { pubkey: string; label?: string }

export type RecipientResult =
  | { ok: true; pubkey: string; label?: string }
  | { ok: false; error: string };

const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * Resolve a /msg target. Only explicit keys (hex or npub) or contacts the
 * user SAVED (by their saved label) are accepted. A handle someone merely
 * claims in a room or a message is never used: anyone can claim any handle.
 */
export function resolveRecipient(
  arg: string,
  contacts: SavedContact[],
  decodeNpub?: (npub: string) => string | null
): RecipientResult {
  const raw = String(arg || '').trim();
  if (!raw) return { ok: false, error: 'usage: /msg @contact message' };

  if (HEX64.test(raw)) {
    const pk = raw.toLowerCase();
    const c = contacts.find(x => x.pubkey.toLowerCase() === pk);
    return { ok: true, pubkey: pk, label: c?.label };
  }

  if (/^npub1[a-z0-9]+$/i.test(raw)) {
    let hex: string | null = null;
    try { hex = decodeNpub ? decodeNpub(raw.toLowerCase()) : null; } catch { hex = null; }
    if (!hex || !HEX64.test(hex)) return { ok: false, error: 'invalid npub' };
    const pk = hex.toLowerCase();
    const c = contacts.find(x => x.pubkey.toLowerCase() === pk);
    return { ok: true, pubkey: pk, label: c?.label };
  }

  const wanted = raw.replace(/^@/, '').toLowerCase();
  if (!wanted) return { ok: false, error: 'usage: /msg @contact message' };
  const matches = contacts.filter(c => String(c.label || '').replace(/^@/, '').toLowerCase() === wanted);
  if (matches.length === 1) return { ok: true, pubkey: matches[0].pubkey.toLowerCase(), label: matches[0].label };
  if (matches.length > 1) return { ok: false, error: `more than one saved contact is called ${raw}; use their npub or key` };
  return { ok: false, error: `no saved contact called ${raw}. Add them from an invite first, or use their npub` };
}

/** /nick validation, matching the profile handle rules. */
export function cleanNick(arg: string): string | null {
  const clean = String(arg || '').replace(/^@/, '').replace(/[^a-z0-9_]/gi, '').toLowerCase().slice(0, 24);
  return clean.length >= 2 ? clean : null;
}

// ── Room-local preferences: mutes and "cleared before" markers ──────────────
// Local only: nothing here is published.

const MUTES_KEY = 'xitchat_room_mutes_v1';
const CLEARED_KEY = 'xitchat_room_cleared_v1';

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) ?? fallback) : fallback;
  } catch { return fallback; }
}
function writeJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* best effort */ }
}

const normMute = (s: string) => String(s || '').trim().replace(/^@/, '').toLowerCase();

export const roomPrefs = {
  listMutes(): string[] { return readJson<string[]>(MUTES_KEY, []); },
  mute(target: string): string | null {
    const t = normMute(target);
    if (!t) return null;
    const list = this.listMutes();
    if (!list.includes(t)) writeJson(MUTES_KEY, [...list, t]);
    return t;
  },
  unmute(target: string): boolean {
    const t = normMute(target);
    const list = this.listMutes();
    if (!list.includes(t)) return false;
    writeJson(MUTES_KEY, list.filter(x => x !== t));
    return true;
  },
  /** Muted if the sender's key or the handle shown on the message matches. */
  isMuted(senderKey?: string, senderHandle?: string): boolean {
    const list = this.listMutes();
    if (list.length === 0) return false;
    const k = normMute(senderKey || '');
    const h = normMute(senderHandle || '');
    return (!!k && list.includes(k)) || (!!h && list.includes(h));
  },
  clearedAt(roomId: string): number {
    return readJson<Record<string, number>>(CLEARED_KEY, {})[roomId] || 0;
  },
  markCleared(roomId: string, at = Date.now()) {
    const map = readJson<Record<string, number>>(CLEARED_KEY, {});
    map[roomId] = at;
    writeJson(CLEARED_KEY, map);
  }
};

/** Distinct recent speakers for /who, newest first. */
export function recentSpeakers(
  messages: { senderId?: string; senderHandle?: string; timestamp?: number }[],
  limit = 20
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of [...messages].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))) {
    if (!m.senderId || m.senderId === 'system') continue;
    const h = m.senderId === 'me' ? 'you' : (m.senderHandle || `@${String(m.senderId).slice(0, 8)}`);
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(h);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Contacts the user saved: added via invite (xitchat_contacts_v1) or verified
 * by safety number (xitchat_trusted_peers_v1). Read directly so this module
 * stays dependency-free; mirrors contactPolicy.listContacts().
 */
export function loadSavedContacts(): SavedContact[] {
  const out = new Map<string, SavedContact>();
  for (const key of ['xitchat_contacts_v1', 'xitchat_trusted_peers_v1']) {
    const list = readJson<{ pubkey?: string; label?: string }[]>(key, []);
    for (const p of Array.isArray(list) ? list : []) {
      if (typeof p?.pubkey !== 'string') continue;
      const pk = p.pubkey.toLowerCase();
      out.set(pk, { pubkey: pk, label: out.get(pk)?.label || p.label });
    }
  }
  return Array.from(out.values());
}
