// Contact policy: who may reach the inbox, who is blocked, and saved reports.
//
// - A sender is a "known contact" if the user added them (invite link) or
//   verified them (safety-number check). Only the latter is "verified". A valid signature only
//   proves which key sent a message, not that the sender is trustworthy.
// - Messages from anyone else land in Message Requests, with links defanged
//   and media hidden until the user accepts.
// - Blocked keys are dropped before any processing (no chat, no ACK).
// - Reports are kept on the device so they can be sent to the safety team.

const BLOCKED_KEY = 'xitchat_blocked_v1';
const ACCEPTED_KEY = 'xitchat_accepted_v1';
const REPORTS_KEY = 'xitchat_reports_v1';
const TRUSTED_KEY = 'xitchat_trusted_peers_v1'; // VERIFIED set: written by trustStore after a safety-number check
const CONTACTS_KEY = 'xitchat_contacts_v1';      // ADDED contacts: invite links, "add contact"

export interface ContactEntry {
  pubkey: string;
  label?: string;
  addedAt: number;
  /** Safety number checked in person (trustStore). */
  verified: boolean;
}
const MAX_REPORTS = 50;

export const SAFETY_EMAIL = 'safety@xitchat.app';

export interface SavedReport {
  pubkey: string;
  handle?: string;
  reason: string;
  reportedAt: number;
  messages: { id: string; text: string; timestamp: number }[];
}

const normalize = (pk: string) => String(pk || '').replace(/^0x/i, '').toLowerCase();

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full: best effort */ }
}

function notifyChanged() {
  try { window.dispatchEvent(new CustomEvent('contactPolicyChanged')); } catch { /* non-browser */ }
}

export const contactPolicy = {
  isBlocked(pubkey: string): boolean {
    const pk = normalize(pubkey);
    if (!pk) return false;
    return readJson<string[]>(BLOCKED_KEY, []).includes(pk);
  },

  block(pubkey: string) {
    const pk = normalize(pubkey);
    if (!pk) return;
    writeJson(ACCEPTED_KEY, readJson<string[]>(ACCEPTED_KEY, []).filter(k => k !== pk));
    const list = readJson<string[]>(BLOCKED_KEY, []);
    if (!list.includes(pk)) writeJson(BLOCKED_KEY, [...list, pk]);
    notifyChanged();
  },

  unblock(pubkey: string) {
    const pk = normalize(pubkey);
    writeJson(BLOCKED_KEY, readJson<string[]>(BLOCKED_KEY, []).filter(k => k !== pk));
    notifyChanged();
  },

  listBlocked(): string[] {
    return readJson<string[]>(BLOCKED_KEY, []);
  },

  /** True when the user added this key as a contact (invite link) or verified it. */
  isKnownContact(pubkey: string): boolean {
    const pk = normalize(pubkey);
    if (!pk) return false;
    return this.listContacts().some(c => c.pubkey === pk);
  },

  /** True only after a safety-number check (verify-peer modal). */
  isVerified(pubkey: string): boolean {
    const pk = normalize(pubkey);
    if (!pk) return false;
    const list = readJson<{ pubkey?: string }[]>(TRUSTED_KEY, []);
    return Array.isArray(list) && list.some(p => normalize(p?.pubkey || '') === pk);
  },

  /**
   * Added contacts plus verified keys (a verified key is always a contact, so
   * users who verified before contacts existed are not downgraded).
   */
  listContacts(): ContactEntry[] {
    const out = new Map<string, ContactEntry>();
    const added = readJson<{ pubkey?: string; label?: string; addedAt?: number }[]>(CONTACTS_KEY, []);
    for (const c of Array.isArray(added) ? added : []) {
      const pk = normalize(c?.pubkey || '');
      if (/^[0-9a-f]{64}$/.test(pk)) out.set(pk, { pubkey: pk, label: c.label, addedAt: Number(c.addedAt) || 0, verified: false });
    }
    const verified = readJson<{ pubkey?: string; label?: string; verifiedAt?: number }[]>(TRUSTED_KEY, []);
    for (const v of Array.isArray(verified) ? verified : []) {
      const pk = normalize(v?.pubkey || '');
      if (!/^[0-9a-f]{64}$/.test(pk)) continue;
      const prev = out.get(pk);
      out.set(pk, { pubkey: pk, label: prev?.label || v.label, addedAt: prev?.addedAt || Number(v.verifiedAt) || 0, verified: true });
    }
    return Array.from(out.values()).sort((a, b) => b.addedAt - a.addedAt);
  },

  /** Add (or relabel) a contact. Does NOT mark it verified. */
  addContact(pubkey: string, label?: string) {
    const pk = normalize(pubkey);
    if (!/^[0-9a-f]{64}$/.test(pk)) return;
    const list = readJson<{ pubkey: string; label?: string; addedAt: number }[]>(CONTACTS_KEY, []).filter(c => normalize(c?.pubkey || '') !== pk);
    const clean = label ? String(label).replace(/[^\w.@-]/g, '').slice(0, 32) : undefined;
    writeJson(CONTACTS_KEY, [{ pubkey: pk, label: clean ? (clean.startsWith('@') ? clean : `@${clean}`) : undefined, addedAt: Date.now() }, ...list]);
    notifyChanged();
  },

  /** Remove from added contacts (verification is removed separately via trustStore.unverify). */
  removeContact(pubkey: string) {
    const pk = normalize(pubkey);
    writeJson(CONTACTS_KEY, readJson<{ pubkey?: string }[]>(CONTACTS_KEY, []).filter(c => normalize(c?.pubkey || '') !== pk));
    notifyChanged();
  },

  /** The user accepted a message request from this key (it is not a verified contact). */
  isAccepted(pubkey: string): boolean {
    const pk = normalize(pubkey);
    return !!pk && readJson<string[]>(ACCEPTED_KEY, []).includes(pk);
  },

  accept(pubkey: string) {
    const pk = normalize(pubkey);
    if (!pk) return;
    const list = readJson<string[]>(ACCEPTED_KEY, []);
    if (!list.includes(pk)) writeJson(ACCEPTED_KEY, [...list, pk]);
    notifyChanged();
  },

  /** May this sender reach the inbox (and receive delivery receipts)? */
  isAllowed(pubkey: string): boolean {
    return this.isKnownContact(pubkey) || this.isAccepted(pubkey);
  },

  /** Display label the user saved for a contact, if any. */
  contactLabel(pubkey: string): string | undefined {
    const pk = normalize(pubkey);
    return this.listContacts().find(c => c.pubkey === pk)?.label;
  },

  saveReport(report: SavedReport) {
    const reports = readJson<SavedReport[]>(REPORTS_KEY, []);
    const next = [{ ...report, pubkey: normalize(report.pubkey) }, ...reports].slice(0, MAX_REPORTS);
    writeJson(REPORTS_KEY, next);
  },

  listReports(): SavedReport[] {
    return readJson<SavedReport[]>(REPORTS_KEY, []);
  },

  /** A mailto: link carrying the report, so the user can send it to the safety team. */
  reportMailto(report: SavedReport): string {
    const lines = [
      `Reported key: ${report.pubkey}`,
      report.handle ? `Shown as: ${report.handle}` : '',
      `Reason: ${report.reason}`,
      `Reported at: ${new Date(report.reportedAt).toISOString()}`,
      '',
      'Messages:',
      ...report.messages.slice(-10).map(m => `[${new Date(m.timestamp).toISOString()}] ${defangLinks(m.text).slice(0, 500)}`)
    ].filter(Boolean);
    return `mailto:${SAFETY_EMAIL}?subject=${encodeURIComponent('XitChat report')}&body=${encodeURIComponent(lines.join('\n'))}`;
  }
};

const URL_PATTERN = /\b((?:https?|ftp):\/\/|www\.)([^\s<>"']+)/gi;

/**
 * Make links in untrusted text non-clickable and visibly altered
 * (https://is.gd/x -> hxxps://is[.]gd/x) so they can be read but not tapped
 * or auto-linked by the OS. Used for message requests from unknown senders.
 */
export function defangLinks(text: string): string {
  return String(text || '').replace(URL_PATTERN, (_m, scheme: string, rest: string) => {
    const s = scheme.toLowerCase().startsWith('http') ? scheme.replace(/^http/i, 'hxxp') : scheme;
    const slash = rest.indexOf('/');
    const host = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? '' : rest.slice(slash);
    return `${s}${host.replace(/\./g, '[.]')}${path}`;
  });
}

export function containsLink(text: string): boolean {
  URL_PATTERN.lastIndex = 0;
  const found = URL_PATTERN.test(String(text || ''));
  URL_PATTERN.lastIndex = 0;
  return found;
}
