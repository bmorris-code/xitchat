// Public, signed community content (gallery posts, trade listings).
//
// Every item is a normal Nostr event signed by the user's identity key, so the
// SAME event travels over the internet (Nostr relays) and over the local mesh
// (Bluetooth / Wi-Fi / LAN relay) and anyone can verify who posted it.
// Nothing here is private: never put private content in these events.

import * as nostrTools from 'nostr-tools';
import { nostrService } from './nostrService';
import { hybridMesh } from './hybridMesh';
import { contactPolicy } from './contactPolicy';
import { verifySignedEvent, type SignedEvent } from './meshEnvelope';
import { geohashChannels } from './geohashChannels';

/** Largest event (JSON chars) also sent over the local mesh; bigger ones go to relays only. */
const MESH_MAX_EVENT_CHARS = 45000;

export type EventHandler = (event: SignedEvent, via: 'nostr' | 'mesh') => void;

interface Registration {
  filter: Record<string, any>;
  match: (ev: SignedEvent) => boolean;
  handler: EventHandler;
  unsub: (() => void) | null;
}

const registrations = new Set<Registration>();
const seen = new Set<string>();
let started = false;

function remember(id: string): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > 5000) {
    // Drop the oldest half (Set keeps insertion order).
    let n = 0;
    for (const k of seen) { if (n++ > 2500) break; seen.delete(k); }
  }
  return true;
}

function deliver(ev: SignedEvent, via: 'nostr' | 'mesh') {
  if (!ev || typeof ev.id !== 'string') return;
  if (!verifySignedEvent(ev)) return;            // forged or tampered
  if (contactPolicy.isBlocked(ev.pubkey)) return; // blocked authors never show
  if (!remember(`${via}:${ev.id}`)) return;
  for (const r of registrations) {
    if (r.match(ev)) {
      try { r.handler(ev, via); } catch (e) { console.warn('public event handler failed', e); }
    }
  }
}

function attach(r: Registration) {
  if (r.unsub) return;
  r.unsub = nostrService.subscribeFilter(r.filter, ev => deliver(ev, 'nostr'));
}

function ensureStarted() {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('meshSignedEvent', (e: any) => deliver(e.detail as SignedEvent, 'mesh'));
  // Relays may connect after a view mounts: attach pending subscriptions then.
  nostrService.subscribe('initialized', () => {
    setTimeout(() => registrations.forEach(attach), 1500);
  });
}

/**
 * Listen for public events matching `filter` (sent to relays) and `match`
 * (applied to everything, including local-mesh deliveries).
 */
export function listenPublicEvents(filter: Record<string, any>, match: (ev: SignedEvent) => boolean, handler: EventHandler): () => void {
  ensureStarted();
  const r: Registration = { filter, match, handler, unsub: null };
  registrations.add(r);
  attach(r);
  // Retry once in case relays were still connecting.
  const retry = setTimeout(() => attach(r), 4000);
  return () => {
    clearTimeout(retry);
    registrations.delete(r);
    try { r.unsub?.(); } catch { /* ignore */ }
  };
}

/** Sign an event template with the identity key. Returns null when the identity is not ready. */
export function signTemplate(kind: number, content: string, tags: string[][]): SignedEvent | null {
  const sk = nostrService.getSecretKeyBytes();
  if (!sk) return null;
  return nostrTools.finalizeEvent({ kind, content, tags, created_at: Math.floor(Date.now() / 1000) }, sk) as unknown as SignedEvent;
}

/**
 * Publish a signed public event to Nostr relays and, if small enough, to the
 * local mesh. Resolves with where it went.
 */
export async function publishPublicEvent(ev: SignedEvent): Promise<{ nostr: boolean; mesh: boolean }> {
  remember(`nostr:${ev.id}`);
  remember(`mesh:${ev.id}`);
  const nostr = await nostrService.publishSignedEvent(ev).catch(() => false);
  let mesh = false;
  const json = JSON.stringify({ type: 'signed_event', event: ev });
  if (json.length <= MESH_MAX_EVENT_CHARS) {
    try { await hybridMesh.sendMessage(json); mesh = true; } catch { mesh = false; }
  }
  return { nostr, mesh };
}

export function tagValue(ev: SignedEvent, name: string): string | undefined {
  return ev.tags.find(t => t[0] === name)?.[1];
}

export function tagValues(ev: SignedEvent, name: string): string[] {
  return ev.tags.filter(t => t[0] === name).map(t => t[1]).filter(Boolean);
}

/** Current coarse (5-char, ~5 km) geohash, if location is known. */
export function coarseGeohash(): string | undefined {
  try {
    const gh = geohashChannels.getCurrentLocation()?.geohash;
    return typeof gh === 'string' && /^[0-9b-hjkmnp-z]{5,}$/.test(gh) ? gh.slice(0, 5) : undefined;
  } catch {
    return undefined;
  }
}

export const isPubkey = (v: string) => /^[0-9a-f]{64}$/i.test(v);
