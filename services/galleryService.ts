// Pics Gallery: shared images as signed public events.
//
// A post is a NIP-68 picture event (kind 20) signed by the identity key, with
// a small JPEG thumbnail inline (data URL in the imeta tag) so it works without
// any image host and over the local mesh. It is PUBLIC: anyone can see it.

import { fitImageDataUrl } from './imageFit';
import { contactPolicy } from './contactPolicy';
import { nostrService } from './nostrService';
import {
  coarseGeohash, listenPublicEvents, publishPublicEvent, signTemplate, tagValue, tagValues
} from './publicEvents';
import type { SignedEvent } from './meshEnvelope';

export const GALLERY_KIND = 20;           // NIP-68 picture event
const GALLERY_TAG = 'xitchat-gallery';
export const MAX_IMAGE_CHARS = 40_000;    // thumbnail target (data URL length)
const HARD_MAX_IMAGE_CHARS = 60_000;      // never accept bigger, sent or received
export const MAX_CAPTION = 200;
const MAX_ITEMS = 200;                    // kept in memory
const MAX_PERSISTED = 40;                 // kept in localStorage (images are big)
const STORAGE_KEY = 'xitchat_gallery_v2';
const LEGACY_KEY = 'xitchat_gallery_images';
const LIKES_KEY = 'xitchat_gallery_likes_v1';
const HISTORY_SEC = 14 * 24 * 3600;

const SAFE_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/;

export interface GalleryItem {
  id: string;            // event id (or legacy local id)
  pubkey: string;        // author identity key ('' for legacy local items)
  url: string;           // validated raster data URL
  caption: string;
  timestamp: number;     // ms
  geohash?: string;
  mine: boolean;
  localOnly?: boolean;   // created before sharing worked; never published
  via?: 'nostr' | 'mesh' | 'self';
}

type Listener = (items: GalleryItem[]) => void;

class GalleryService {
  private items = new Map<string, GalleryItem>();
  private listeners = new Set<Listener>();
  private stopListening: (() => void) | null = null;

  constructor() {
    this.load();
  }

  private myPubkey(): string {
    return nostrService.getPublicKey() || localStorage.getItem('xitchat_pubkey') || '';
  }

  private load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      if (Array.isArray(saved)) {
        for (const it of saved) {
          if (it?.id && typeof it.url === 'string' && SAFE_IMAGE.test(it.url)) this.items.set(it.id, it);
        }
      }
      // Images saved by the old gallery were never shared with anyone.
      const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]');
      if (Array.isArray(legacy)) {
        for (const it of legacy) {
          if (!it?.id || typeof it.url !== 'string' || !SAFE_IMAGE.test(it.url)) continue;
          if (this.items.has(it.id)) continue;
          this.items.set(it.id, {
            id: it.id, pubkey: '', url: it.url, caption: String(it.caption || '').slice(0, MAX_CAPTION),
            timestamp: Number(it.timestamp) || Date.now(), mine: true, localOnly: true, via: 'self'
          });
        }
      }
    } catch { /* corrupt storage: start empty */ }
  }

  private persist() {
    const list = this.list().filter(i => i.mine || !i.localOnly).slice(0, MAX_PERSISTED);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
      // Storage full: keep fewer.
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, 10))); } catch { /* give up */ }
    }
  }

  private emit() {
    const list = this.list();
    this.listeners.forEach(l => l(list));
  }

  /** Newest first, nearby (same ~20 km area) first when location is known. */
  list(): GalleryItem[] {
    const here = coarseGeohash()?.slice(0, 4);
    return Array.from(this.items.values())
      .filter(i => !i.pubkey || !contactPolicy.isBlocked(i.pubkey))
      .sort((a, b) => {
        if (here) {
          const an = a.geohash?.startsWith(here) ? 1 : 0;
          const bn = b.geohash?.startsWith(here) ? 1 : 0;
          if (an !== bn) return bn - an;
        }
        return b.timestamp - a.timestamp;
      });
  }

  isNearby(item: GalleryItem): boolean {
    const here = coarseGeohash()?.slice(0, 4);
    return !!here && !!item.geohash?.startsWith(here);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (!this.stopListening) this.start();
    listener(this.list());
    return () => { this.listeners.delete(listener); };
  }

  private start() {
    this.stopListening = listenPublicEvents(
      { kinds: [GALLERY_KIND], '#t': [GALLERY_TAG], since: Math.floor(Date.now() / 1000) - HISTORY_SEC, limit: 100 },
      ev => ev.kind === GALLERY_KIND && tagValues(ev, 't').includes(GALLERY_TAG),
      (ev, via) => this.receive(ev, via)
    );
  }

  private parse(ev: SignedEvent): { url: string; caption: string } | null {
    const imeta = ev.tags.find(t => t[0] === 'imeta');
    const urlEntry = imeta?.slice(1).find(v => typeof v === 'string' && v.startsWith('url '));
    const url = urlEntry ? urlEntry.slice(4) : '';
    if (!url || url.length > HARD_MAX_IMAGE_CHARS || !SAFE_IMAGE.test(url)) return null;
    const caption = String(ev.content || tagValue(ev, 'title') || '').slice(0, MAX_CAPTION);
    return { url, caption };
  }

  private receive(ev: SignedEvent, via: 'nostr' | 'mesh') {
    if (this.items.has(ev.id)) return;
    const parsed = this.parse(ev);
    if (!parsed) return;
    const gh = tagValue(ev, 'g');
    this.items.set(ev.id, {
      id: ev.id,
      pubkey: ev.pubkey,
      url: parsed.url,
      caption: parsed.caption,
      timestamp: Math.min(ev.created_at * 1000, Date.now()),
      geohash: gh && /^[0-9b-hjkmnp-z]{1,12}$/.test(gh) ? gh.slice(0, 5) : undefined,
      mine: ev.pubkey === this.myPubkey(),
      via
    });
    this.trim();
    this.persist();
    this.emit();
  }

  private trim() {
    if (this.items.size <= MAX_ITEMS) return;
    const keep = this.list().slice(0, MAX_ITEMS);
    const keepIds = new Set(keep.map(i => i.id));
    for (const id of Array.from(this.items.keys())) if (!keepIds.has(id)) this.items.delete(id);
  }

  /**
   * Shrink, sign and publish an image. Throws an Error with a user-facing
   * message when it cannot be shared.
   */
  async share(dataUrl: string, caption: string): Promise<{ nostr: boolean; mesh: boolean }> {
    const text = caption.trim().slice(0, MAX_CAPTION);
    if (!text) throw new Error('Add a caption first.');
    const small = await fitImageDataUrl(dataUrl, MAX_IMAGE_CHARS);
    if (!small || small.length > HARD_MAX_IMAGE_CHARS || !SAFE_IMAGE.test(small)) {
      throw new Error('This image is too large to share, even after shrinking. Try a smaller picture.');
    }
    const dims = await imageSize(small);
    const tags: string[][] = [
      ['imeta', `url ${small}`, 'm image/jpeg', ...(dims ? [`dim ${dims.w}x${dims.h}`] : []), `alt ${text}`],
      ['title', text.slice(0, 80)],
      ['t', 'xitchat'],
      ['t', GALLERY_TAG],
      ['client', 'xitchat']
    ];
    const gh = coarseGeohash();
    if (gh) tags.push(['g', gh]);
    const ev = signTemplate(GALLERY_KIND, text, tags);
    if (!ev) throw new Error('Your identity is still loading. Try again in a moment.');

    this.items.set(ev.id, {
      id: ev.id, pubkey: ev.pubkey, url: small, caption: text, timestamp: Date.now(),
      geohash: gh, mine: true, via: 'self'
    });
    this.persist();
    this.emit();

    const result = await publishPublicEvent(ev);
    if (!result.nostr && !result.mesh) {
      throw new Error('Saved, but not shared yet: no relay or nearby device is reachable right now.');
    }
    return result;
  }

  /** Remove locally; for your own posts also ask relays to delete (NIP-09). */
  async remove(id: string): Promise<void> {
    const item = this.items.get(id);
    this.items.delete(id);
    this.persist();
    this.emit();
    if (item?.mine && !item.localOnly && item.pubkey) {
      const del = signTemplate(5, 'deleted', [['e', id], ['k', String(GALLERY_KIND)]]);
      if (del) await nostrService.publishSignedEvent(del).catch(() => false);
    }
  }

  /** Block an author: hides all their posts now and in future. */
  blockAuthor(pubkey: string) {
    if (!pubkey) return;
    contactPolicy.block(pubkey);
    for (const [id, it] of this.items) if (it.pubkey === pubkey) this.items.delete(id);
    this.persist();
    this.emit();
  }

  /** Save a report, block the author, and return a mailto link for the safety team. */
  report(item: GalleryItem): string | null {
    if (!item.pubkey) return null;
    const report = {
      pubkey: item.pubkey,
      handle: contactPolicy.contactLabel(item.pubkey) || `@${item.pubkey.slice(0, 8)}`,
      reason: 'Gallery post reported by user',
      reportedAt: Date.now(),
      messages: [{ id: item.id, text: `[image] ${item.caption}`, timestamp: item.timestamp }]
    };
    contactPolicy.saveReport(report);
    this.blockAuthor(item.pubkey);
    return contactPolicy.reportMailto(report);
  }

  // Likes are local only (no public like events).
  getLikes(): Set<string> {
    try { return new Set(JSON.parse(localStorage.getItem(LIKES_KEY) || '[]')); } catch { return new Set(); }
  }
  toggleLike(id: string): Set<string> {
    const likes = this.getLikes();
    if (likes.has(id)) likes.delete(id); else likes.add(id);
    try { localStorage.setItem(LIKES_KEY, JSON.stringify(Array.from(likes).slice(-500))); } catch { /* ignore */ }
    return likes;
  }

  authorLabel(item: GalleryItem): string {
    if (item.mine) return 'you';
    if (!item.pubkey) return 'local';
    return contactPolicy.contactLabel(item.pubkey) || `@${item.pubkey.slice(0, 8)}`;
  }
}

function imageSize(src: string): Promise<{ w: number; h: number } | null> {
  return new Promise(resolve => {
    if (typeof Image === 'undefined') return resolve(null);
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export const galleryService = new GalleryService();
