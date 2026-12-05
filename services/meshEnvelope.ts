// Mesh envelope: every payload that crosses any transport (BLE, Wi-Fi Direct,
// local relay, WebRTC, BroadcastChannel, Nostr) is a signed Nostr event wrapped
// in a small frame that carries a TTL and hop count for store-and-forward relay.
//
//  - Private 1:1 messages are NIP-17 gift wraps (kind 1059 → kind 13 seal →
//    kind 14 rumor, NIP-44 encrypted). Only the recipient can open them, and
//    the seal signature authenticates the real sender.
//  - Public mesh items (hello, buzz, room traffic, presence, games) are plain
//    signed events of MESH_PUBLIC_KIND. Receivers drop anything whose
//    signature does not verify.
//
// Relaying nodes never need to read a gift wrap: they relay it opaquely.

import * as nostrTools from 'nostr-tools';

export const MESH_PUBLIC_KIND = 20420; // ephemeral range: relays don't store it
export const SEAL_KIND = 13;
export const DM_RUMOR_KIND = 14;
export const GIFT_WRAP_KIND = 1059;

export const FRAME_VERSION = 2;
export const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_TTL = 6;
export const DEFAULT_DM_TTL = 4;

export interface SignedEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface MeshFrame {
  xc: number;      // frame version
  ev: SignedEvent; // signed Nostr event (public or gift wrap)
  ttl: number;     // remaining hops this frame may still travel
  hops: number;    // hops travelled so far (0 = came straight from the author)
}

export interface UnwrappedDM {
  id: string;        // rumor id (stable across transports, used for dedupe)
  sender: string;    // authenticated sender pubkey (hex, x-only)
  content: string;
  createdAt: number; // seconds
  tags: string[][];
}

const HEX64 = /^[0-9a-f]{64}$/;

export function isPubkeyHex(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}

export function encodeFrame(ev: SignedEvent, ttl: number, hops = 0): string {
  const frame: MeshFrame = { xc: FRAME_VERSION, ev, ttl: Math.max(0, Math.min(MAX_TTL, ttl)), hops };
  return JSON.stringify(frame);
}

/** Parse a raw transport string into a frame. Returns null for anything else. */
export function parseFrame(raw: unknown): MeshFrame | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_FRAME_BYTES || !raw.startsWith('{"xc":')) return null;
  try {
    const f = JSON.parse(raw);
    if (!f || f.xc !== FRAME_VERSION || !f.ev || typeof f.ev !== 'object') return null;
    const ev = f.ev;
    if (typeof ev.id !== 'string' || !isPubkeyHex(ev.pubkey) || typeof ev.sig !== 'string' ||
        typeof ev.kind !== 'number' || typeof ev.content !== 'string' ||
        typeof ev.created_at !== 'number' || !Array.isArray(ev.tags)) return null;
    const ttl = Number.isInteger(f.ttl) ? Math.max(0, Math.min(MAX_TTL, f.ttl)) : 0;
    const hops = Number.isInteger(f.hops) ? Math.max(0, Math.min(32, f.hops)) : 0;
    return { xc: FRAME_VERSION, ev, ttl, hops };
  } catch {
    return null;
  }
}

/** Verifies the event id and Schnorr signature. */
export function verifySignedEvent(ev: SignedEvent): boolean {
  try {
    return nostrTools.verifyEvent(ev as any);
  } catch {
    return false;
  }
}

export function signPublicEvent(secretKey: Uint8Array, content: string, extraTags: string[][] = []): SignedEvent {
  return nostrTools.finalizeEvent(
    {
      kind: MESH_PUBLIC_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['t', 'xitchat'], ...extraTags],
      content
    },
    secretKey
  ) as SignedEvent;
}

/** NIP-17 private message wrapped for one recipient. */
export function wrapDirectMessage(secretKey: Uint8Array, recipientPubkey: string, content: string): SignedEvent {
  if (!isPubkeyHex(recipientPubkey)) throw new Error('Recipient must be a 64-char hex pubkey');
  return nostrTools.nip59.wrapEvent(
    {
      kind: DM_RUMOR_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', recipientPubkey]],
      content
    },
    secretKey,
    recipientPubkey
  ) as SignedEvent;
}

export function giftWrapRecipient(ev: SignedEvent): string | null {
  if (ev.kind !== GIFT_WRAP_KIND) return null;
  const p = ev.tags.find(t => t[0] === 'p' && isPubkeyHex(t[1]));
  return p ? p[1] : null;
}

/**
 * Opens a gift wrap addressed to us. Unlike nip59.unwrapEvent this also checks
 * the seal signature, that the seal author equals the rumor author (NIP-17
 * requirement — otherwise any sender could impersonate another), and the
 * rumor id. Returns null if anything fails.
 */
export function unwrapDirectMessage(wrap: SignedEvent, secretKey: Uint8Array): UnwrappedDM | null {
  try {
    if (wrap.kind !== GIFT_WRAP_KIND) return null;
    const wrapKey = nostrTools.nip44.getConversationKey(secretKey, wrap.pubkey);
    const seal = JSON.parse(nostrTools.nip44.decrypt(wrap.content, wrapKey)) as SignedEvent;
    if (!seal || seal.kind !== SEAL_KIND || !verifySignedEvent(seal)) return null;

    const sealKey = nostrTools.nip44.getConversationKey(secretKey, seal.pubkey);
    const rumor = JSON.parse(nostrTools.nip44.decrypt(seal.content, sealKey));
    if (!rumor || rumor.pubkey !== seal.pubkey) return null;
    if (rumor.kind !== DM_RUMOR_KIND || typeof rumor.content !== 'string') return null;
    if (nostrTools.getEventHash(rumor) !== rumor.id) return null;

    return {
      id: rumor.id,
      sender: seal.pubkey,
      content: rumor.content,
      createdAt: rumor.created_at,
      tags: Array.isArray(rumor.tags) ? rumor.tags : []
    };
  } catch {
    return null;
  }
}

/** Bounded insertion-ordered set used to drop duplicates and stop relay loops. */
export class SeenCache {
  private items = new Map<string, number>();
  private readonly max: number;
  constructor(max = 4000) { this.max = max; }

  has(id: string): boolean { return this.items.has(id); }

  /** Returns true if the id was new (and records it). */
  add(id: string): boolean {
    if (this.items.has(id)) return false;
    this.items.set(id, Date.now());
    if (this.items.size > this.max) {
      const oldest = this.items.keys().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
    return true;
  }
}
