// Local Trade board: NIP-99 classified listings (kind 30402).
//
// Each listing is an addressable event ('d' tag) signed by the identity key,
// so it reaches other users over Nostr relays worldwide AND over the local
// mesh, and anyone can verify who posted it. Listings are PUBLIC.
// Prices are free text (ZAR or XC); there are no payments here.

import { myHandleRaw } from './displayName';
import type { Listing } from '../types';
import { contactPolicy } from './contactPolicy';
import { nostrService } from './nostrService';
import {
  coarseGeohash, listenPublicEvents, publishPublicEvent, signTemplate, tagValue, tagValues
} from './publicEvents';
import type { SignedEvent } from './meshEnvelope';

export const LISTING_KIND = 30402;  // NIP-99 classified listing
const TRADE_TAG = 'xitchat-trade';
const STORAGE_KEY = 'xitchat_trade_v2';
const LEGACY_KEY = 'marketplace_listings';
const LISTING_LIFETIME_SEC = 30 * 24 * 3600;
const MAX_LISTINGS = 200;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 2000;
const MAX_PRICE = 40;

type Category = Listing['category'];
const CATEGORIES: Category[] = ['HAVE', 'WANT', 'SERVICE', 'EVENT'];

export interface MarketplaceListing extends Listing {
  /** `${pubkey}:${d}` — the listing's address; stable across edits. */
  id: string;
  d: string;
  pubkey: string;
  location?: string;      // coarse geohash
  expiresAt?: number;     // ms
  mine: boolean;
  unpublished?: boolean;  // legacy local listing waiting to be shared
  via?: 'nostr' | 'mesh' | 'self';
}

export interface MarketplaceStats {
  totalListings: number;
  activeListings: number;
  categories: { [key: string]: number };
  recentActivity: number;
  lastUpdate: number;
}

type ListingInput = {
  title: string;
  price: string;
  category: Category;
  description: string;
};

function parsePrice(text: string): string[] | null {
  const t = text.trim();
  let m = t.match(/^(?:R|ZAR)\s*([\d][\d\s.,]*)$/i) || t.match(/^([\d][\d\s.,]*)\s*(?:R|ZAR|rand)$/i);
  if (m) return ['price', m[1].replace(/[\s,]/g, ''), 'ZAR'];
  m = t.match(/^([\d][\d\s.,]*)\s*XC$/i) || t.match(/^XC\s*([\d][\d\s.,]*)$/i);
  if (m) return ['price', m[1].replace(/[\s,]/g, ''), 'XC'];
  return null;
}

function randomD(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return 'xt-' + Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
}

class RealMarketplaceService {
  private listings: Map<string, MarketplaceListing> = new Map();
  private createdAt: Map<string, number> = new Map(); // id -> newest event created_at seen
  private listeners: { [key: string]: ((data: any) => void)[] } = {};
  private stats: MarketplaceStats = {
    totalListings: 0, activeListings: 0, categories: {}, recentActivity: 0, lastUpdate: Date.now()
  };
  private stopListening: (() => void) | null = null;
  private publishRetry: number | null = null;

  constructor() {
    this.load();
    if (typeof window !== 'undefined') {
      // Start receiving right away so listings are there when the view opens.
      setTimeout(() => this.start(), 0);
    }
  }

  private myPubkey(): string {
    return nostrService.getPublicKey() || localStorage.getItem('xitchat_pubkey') || '';
  }

  private myHandle(): string {
    const h = myHandleRaw();
    return h.startsWith('@') ? h : `@${h}`;
  }

  // ── storage ──────────────────────────────────────────────────────────────
  private load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      if (Array.isArray(saved)) for (const l of saved) if (l?.id && l?.title) this.listings.set(l.id, l);
      // Listings from the old board were never shared beyond this device.
      // Keep the user's own (not expired) and publish them once the identity is ready.
      const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]');
      if (Array.isArray(legacy)) {
        for (const l of legacy) {
          if (l?.nodeId !== 'me' || !l?.title) continue;
          if (l.expiresAt && l.expiresAt < Date.now()) continue;
          const d = randomD();
          const id = `local:${d}`;
          this.listings.set(id, {
            id, d, pubkey: '', title: String(l.title).slice(0, MAX_TITLE),
            description: String(l.description || '').slice(0, MAX_DESCRIPTION),
            price: String(l.price || 'Negotiable').slice(0, MAX_PRICE),
            category: CATEGORIES.includes(l.category) ? l.category : 'HAVE',
            senderHandle: this.myHandle(), timestamp: Number(l.timestamp) || Date.now(),
            mine: true, unpublished: true, via: 'self'
          });
        }
        localStorage.removeItem(LEGACY_KEY);
      }
    } catch { /* corrupt storage: start empty */ }
    this.updateStats();
  }

  private save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.getListings().slice(0, MAX_LISTINGS)));
    } catch { /* storage full */ }
  }

  // ── network ──────────────────────────────────────────────────────────────
  private start() {
    if (this.stopListening) return;
    this.stopListening = listenPublicEvents(
      { kinds: [LISTING_KIND], '#t': [TRADE_TAG], since: Math.floor(Date.now() / 1000) - LISTING_LIFETIME_SEC, limit: MAX_LISTINGS },
      ev => ev.kind === LISTING_KIND && tagValues(ev, 't').includes(TRADE_TAG),
      (ev, via) => this.receive(ev, via)
    );
    nostrService.subscribe('initialized', () => setTimeout(() => this.publishPending(), 2000));
    this.publishRetry = window.setInterval(() => this.publishPending(), 60000);
    setTimeout(() => this.publishPending(), 5000);
  }

  private receive(ev: SignedEvent, via: 'nostr' | 'mesh') {
    const d = tagValue(ev, 'd');
    const title = (tagValue(ev, 'title') || '').trim();
    if (!d || !title || d.length > 64) return;
    const id = `${ev.pubkey}:${d}`;

    // Addressable: only the newest version of a listing counts.
    const prev = this.createdAt.get(id);
    if (prev !== undefined && prev >= ev.created_at) return;
    this.createdAt.set(id, ev.created_at);

    const expiration = Number(tagValue(ev, 'expiration'));
    const status = (tagValue(ev, 'status') || 'active').toLowerCase();
    if (status !== 'active' || (expiration && expiration * 1000 < Date.now())) {
      if (this.listings.delete(id)) {
        this.afterChange();
        this.notifyListeners('listingRemoved', { id });
      }
      return;
    }

    const catTag = (tagValue(ev, 'xitchat_category') || '').toUpperCase() as Category;
    const category = CATEGORIES.includes(catTag) ? catTag : 'HAVE';
    const priceTag = ev.tags.find(t => t[0] === 'price');
    const price = (tagValue(ev, 'xitchat_price') || (priceTag ? `${priceTag[1]} ${priceTag[2] || ''}`.trim() : 'Negotiable')).slice(0, MAX_PRICE);
    const gh = tagValue(ev, 'g');
    const mine = ev.pubkey === this.myPubkey();

    const listing: MarketplaceListing = {
      id, d, pubkey: ev.pubkey,
      title: title.slice(0, MAX_TITLE),
      description: String(ev.content || tagValue(ev, 'summary') || '').slice(0, MAX_DESCRIPTION),
      price,
      category,
      senderHandle: mine ? this.myHandle() : (contactPolicy.contactLabel(ev.pubkey) || `@${ev.pubkey.slice(0, 8)}`),
      timestamp: (Number(tagValue(ev, 'published_at')) || ev.created_at) * 1000,
      location: gh && /^[0-9b-hjkmnp-z]{1,12}$/.test(gh) ? gh.slice(0, 5) : undefined,
      expiresAt: expiration ? expiration * 1000 : undefined,
      mine,
      via
    };
    const existed = this.listings.has(id);
    this.listings.set(id, listing);
    this.afterChange();
    this.stats.recentActivity++;
    this.notifyListeners(existed ? 'listingUpdated' : 'listingReceived', listing);
  }

  private buildEvent(l: { d: string; title: string; description: string; price: string; category: Category; timestamp: number; location?: string }, status: 'active' | 'sold'): SignedEvent | null {
    const publishedAt = Math.floor(l.timestamp / 1000);
    const tags: string[][] = [
      ['d', l.d],
      ['title', l.title],
      ['summary', l.description.slice(0, 140)],
      ['published_at', String(publishedAt)],
      ['status', status],
      ['expiration', String(publishedAt + LISTING_LIFETIME_SEC)],
      ['t', 'xitchat'],
      ['t', TRADE_TAG],
      ['t', l.category.toLowerCase()],
      ['xitchat_category', l.category],
      ['xitchat_price', l.price],
      ['client', 'xitchat']
    ];
    const price = parsePrice(l.price);
    if (price) tags.push(price);
    if (l.location) tags.push(['g', l.location]);
    return signTemplate(LISTING_KIND, l.description, tags);
  }

  /** Publish legacy/unsent listings once the identity is ready. */
  private async publishPending() {
    const pending = Array.from(this.listings.values()).filter(l => l.mine && l.unpublished);
    for (const l of pending) {
      const ev = this.buildEvent(l, 'active');
      if (!ev) return; // identity not ready yet
      const res = await publishPublicEvent(ev);
      if (!res.nostr && !res.mesh) return;
      this.listings.delete(l.id);
      const id = `${ev.pubkey}:${l.d}`;
      this.createdAt.set(id, ev.created_at);
      this.listings.set(id, { ...l, id, pubkey: ev.pubkey, unpublished: false });
      this.afterChange();
      this.notifyListeners('listingUpdated', this.listings.get(id));
    }
  }

  // ── public API ───────────────────────────────────────────────────────────
  /** Publish a new listing. Returns where it went; throws a user-facing Error on failure. */
  async addListing(input: ListingInput): Promise<{ id: string; nostr: boolean; mesh: boolean }> {
    const title = input.title.trim().slice(0, MAX_TITLE);
    const description = input.description.trim().slice(0, MAX_DESCRIPTION);
    const price = (input.price || 'Negotiable').trim().slice(0, MAX_PRICE) || 'Negotiable';
    if (!title || !description) throw new Error('Add a title and a description.');
    const category = CATEGORIES.includes(input.category) ? input.category : 'HAVE';
    const d = randomD();
    const timestamp = Date.now();
    const location = coarseGeohash();
    const ev = this.buildEvent({ d, title, description, price, category, timestamp, location }, 'active');
    if (!ev) throw new Error('Your identity is still loading. Try again in a moment.');

    const id = `${ev.pubkey}:${d}`;
    this.createdAt.set(id, ev.created_at);
    const listing: MarketplaceListing = {
      id, d, pubkey: ev.pubkey, title, description, price, category,
      senderHandle: this.myHandle(), timestamp, location,
      expiresAt: (Math.floor(timestamp / 1000) + LISTING_LIFETIME_SEC) * 1000,
      mine: true, via: 'self'
    };
    this.listings.set(id, listing);
    this.afterChange();
    this.notifyListeners('listingAdded', listing);

    const res = await publishPublicEvent(ev);
    if (!res.nostr && !res.mesh) {
      listing.unpublished = true;
      this.save();
      throw new Error('Saved, but not shared yet: no relay or nearby device is reachable. It will be sent automatically.');
    }
    return { id, ...res };
  }

  /** Take your listing down: republish as sold (replaces it everywhere) and request deletion. */
  async removeListing(id: string): Promise<boolean> {
    const l = this.listings.get(id);
    if (!l) return false;
    this.listings.delete(id);
    this.afterChange();
    this.notifyListeners('listingRemoved', { id, listing: l });
    if (l.mine && !l.unpublished) {
      const sold = this.buildEvent(l, 'sold');
      if (sold) {
        this.createdAt.set(id, sold.created_at);
        await publishPublicEvent(sold);
        const del = signTemplate(5, 'listing removed', [['a', `${LISTING_KIND}:${sold.pubkey}:${l.d}`], ['k', String(LISTING_KIND)]]);
        if (del) await nostrService.publishSignedEvent(del).catch(() => false);
      }
    }
    return true;
  }

  /** Hide every listing from a key and block it. */
  blockSeller(pubkey: string) {
    contactPolicy.block(pubkey);
    for (const [id, l] of this.listings) if (l.pubkey === pubkey) this.listings.delete(id);
    this.afterChange();
    this.notifyListeners('listingsReset', null);
  }

  /** Save a report, block the seller and return a mailto link for the safety team. */
  reportListing(id: string): string | null {
    const l = this.listings.get(id);
    if (!l || !l.pubkey || l.mine) return null;
    const report = {
      pubkey: l.pubkey,
      handle: l.senderHandle,
      reason: 'Trade listing reported by user',
      reportedAt: Date.now(),
      messages: [{ id: l.id, text: `[${l.category}] ${l.title} | ${l.price} | ${l.description}`, timestamp: l.timestamp }]
    };
    contactPolicy.saveReport(report);
    this.blockSeller(l.pubkey);
    return contactPolicy.reportMailto(report);
  }

  private afterChange() {
    // Cap memory: drop the oldest listings from others first.
    if (this.listings.size > MAX_LISTINGS) {
      const others = Array.from(this.listings.values()).filter(l => !l.mine).sort((a, b) => a.timestamp - b.timestamp);
      for (const l of others) {
        if (this.listings.size <= MAX_LISTINGS) break;
        this.listings.delete(l.id);
      }
    }
    this.updateStats();
    this.save();
    this.stats.lastUpdate = Date.now();
    this.notifyListeners('syncCompleted', this.stats);
  }

  private updateStats() {
    const active = this.getListings();
    this.stats.totalListings = this.listings.size;
    this.stats.activeListings = active.length;
    this.stats.categories = {};
    active.forEach(l => { this.stats.categories[l.category] = (this.stats.categories[l.category] || 0) + 1; });
  }

  /** Active listings, nearby (~20 km) first, then newest. Blocked sellers are never returned. */
  getListings(filter?: 'ALL' | Category): MarketplaceListing[] {
    const now = Date.now();
    const here = coarseGeohash()?.slice(0, 4);
    const list = Array.from(this.listings.values())
      .filter(l => !l.expiresAt || l.expiresAt > now)
      .filter(l => !l.pubkey || !contactPolicy.isBlocked(l.pubkey))
      .filter(l => !filter || filter === 'ALL' || l.category === filter)
      .sort((a, b) => {
        if (here) {
          const an = a.location?.startsWith(here) ? 1 : 0;
          const bn = b.location?.startsWith(here) ? 1 : 0;
          if (an !== bn) return bn - an;
        }
        return b.timestamp - a.timestamp;
      });
    return list;
  }

  isNearby(l: MarketplaceListing): boolean {
    const here = coarseGeohash()?.slice(0, 4);
    return !!here && !!l.location?.startsWith(here);
  }

  getStats(): MarketplaceStats { return { ...this.stats }; }
  getListing(id: string): MarketplaceListing | undefined { return this.listings.get(id); }

  searchListings(query: string): MarketplaceListing[] {
    const q = query.toLowerCase();
    return this.getListings().filter(l =>
      l.title.toLowerCase().includes(q) || l.description.toLowerCase().includes(q) || l.senderHandle.toLowerCase().includes(q)
    );
  }

  subscribe(event: string, callback: (data: any) => void): () => void {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(callback);
    return () => { this.listeners[event] = this.listeners[event].filter(cb => cb !== callback); };
  }

  private notifyListeners(event: string, data: any) {
    (this.listeners[event] || []).forEach(cb => { try { cb(data); } catch { /* listener error */ } });
  }

  destroy() {
    if (this.publishRetry) clearInterval(this.publishRetry);
    this.stopListening?.();
    this.stopListening = null;
    this.save();
  }
}

export const realMarketplaceService = new RealMarketplaceService();
