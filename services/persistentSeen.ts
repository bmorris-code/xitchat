// Bounded set of message ids that survives restarts.
//
// Nostr relays re-deliver up to two days of gift wraps on every start, and
// mesh peers hand over their store-and-forward queue on every new link. An
// in-memory cache forgets everything on restart, so without this set the same
// private message (or payment / trade / AI request) would be processed again.

interface StoredSeen {
  v: 1;
  items: Array<[string, number]>; // [id, first-seen epoch seconds]
}

export class PersistentSeenSet {
  private items = new Map<string, number>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly storageKey: string;
  private readonly max: number;
  private readonly maxAgeSec: number;

  constructor(storageKey: string, max = 3000, maxAgeSec = 7 * 24 * 3600) {
    this.storageKey = storageKey;
    this.max = max;
    this.maxAgeSec = maxAgeSec;
    this.load();
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Returns true if the id was new (and records it). */
  add(id: string): boolean {
    if (!id || this.items.has(id)) return false;
    this.items.set(id, Math.floor(Date.now() / 1000));
    while (this.items.size > this.max) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
    this.scheduleSave();
    return true;
  }

  private load(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as StoredSeen;
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.items)) return;
      const cutoff = Math.floor(Date.now() / 1000) - this.maxAgeSec;
      for (const entry of parsed.items.slice(-this.max)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number' && entry[1] >= cutoff) {
          this.items.set(entry[0], entry[1]);
        }
      }
    } catch {
      // Corrupt entry: start empty rather than fail the app.
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 1000);
  }

  private save(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const data: StoredSeen = { v: 1, items: Array.from(this.items.entries()) };
      localStorage.setItem(this.storageKey, JSON.stringify(data));
    } catch {
      // Quota or private mode: keep working from memory.
    }
  }
}
