// Nostr Protocol Service for XitChat
// Implements decentralized global communication using Nostr relays

// NOTE: nostr-tools v2.x handles hash configuration automatically

import * as nostrTools from 'nostr-tools';
import * as secp256k1 from '@noble/secp256k1';
import { networkStateManager, NetworkService } from './networkStateManager';
import { identityService } from './identityService';
import {
  GIFT_WRAP_KIND, MESH_PUBLIC_KIND, SeenCache, SignedEvent,
  unwrapDirectMessage, wrapDirectMessage
} from './meshEnvelope';

// Hash configuration handled automatically by nostr-tools v2.x

export interface NostrPeer {
  id: string;
  publicKey: string;
  name?: string;
  picture?: string;
  about?: string;
  nip05?: string;
  lastSeen: Date;
  isConnected: boolean;
}

export interface NostrMessage {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/**
 * What XitChat publishes as presence (kind 30315, d=xitchat-presence).
 * Deliberately minimal: a display handle, a COARSE area (≤5-char geohash,
 * ~5 km), transport capabilities and a hidden flag. No name, device, rooms,
 * precise location or signal data. The author pubkey and time come from the
 * signed event itself, never from this content.
 */
export interface NostrPresenceEvent {
  handle?: string;
  geohash?: string;
  caps?: string[];
  hidden?: boolean;
}

/** A verified presence event as delivered to the app. */
export interface PresenceSighting {
  pubkey: string;        // event author (signature-checked)
  handle?: string;       // self-chosen display handle, sanitised
  geohash?: string;      // ≤5 chars, base32
  caps: string[];
  hidden: boolean;       // the author turned "show me on radar" off
  seenAt: number;        // ms, from the signed created_at
}

const PRESENCE_CAPS = new Set(['webrtc', 'nostr', 'bluetooth', 'wifi', 'broadcast']);
/** Presence older than this is ignored; publishers refresh every 60 s. */
export const PRESENCE_MAX_AGE_MS = 5 * 60 * 1000;

class NostrService {
  private pool: any = null;
  private privateKey: string | null = null;
  private publicKey: string | null = null;

  // ── FIX #2: cache key bytes — computed once, reused everywhere ──
  private privateKeyBytes: Uint8Array | null = null;

  private connectedRelays: Set<string> = new Set();
  private failedRelays: Set<string> = new Set();
  private peers: Map<string, NostrPeer> = new Map();
  private listeners: { [key: string]: ((data: any) => void)[] } = {};
  private isInitialized = false;
  private seenWraps = new SeenCache(2000);

  // ── FIX #1: shared init promise to prevent concurrent initialize() races ──
  private initPromise: Promise<boolean> | null = null;

  // Rate limiter: max 1 broadcast per second to avoid relay rate-limiting
  private lastBroadcastTime = 0;
  private readonly BROADCAST_MIN_INTERVAL_MS = 1100; // ~1 per second max

  // ── FIX #3: track subscriptions so they can be closed on re-init ──
  private eventSubscription: any = null;
  private presenceSubscription: any = null;

  private serviceInfo: NetworkService = {
    name: 'nostr',
    isConnected: false,
    isHealthy: false,
    lastCheck: 0,
    reconnectAttempts: 0,
    maxReconnectAttempts: 5,
    reconnectDelay: 3000
  };

  private readonly defaultRelays = [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.primal.net',
    'wss://nostr.mom',
    'wss://nostr.wine'
  ];

  private readonly PRESENCE_KIND = 30315;

  public isConnected(): boolean {
    return this.isInitialized && this.connectedRelays.size > 0;
  }

  private getQueryRelays(): string[] {
    const connected = Array.from(this.connectedRelays);
    return connected.length > 0 ? connected : this.defaultRelays;
  }

  private getPublishRelays(): string[] {
    return Array.from(this.connectedRelays);
  }

  private isValidHexPubkey(value: string): boolean {
    return /^[0-9a-f]{64}$/i.test(value);
  }

  private isValidNpub(value: string): boolean {
    if (!/^npub1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/i.test(value)) return false;
    try {
      const decoded = nostrTools.nip19.decode(value as any);
      return (decoded.type as unknown as string) === 'npub' &&
        typeof decoded.data === 'string' &&
        this.isValidHexPubkey(decoded.data);
    } catch { return false; }
  }

  isValidRecipientKey(value: string): boolean {
    if (!value || typeof value !== 'string') return false;
    if (this.isValidHexPubkey(value)) return true;
    if (value.startsWith('npub')) return this.isValidNpub(value);
    return false;
  }

  // ── FIX #1: initialize() returns the shared in-flight promise ────────────
  async initialize(privateKey?: string): Promise<boolean> {
    if (this.isInitialized) return true;
    if (this.initPromise) return this.initPromise; // share in-flight promise

    this.initPromise = this._doInitialize(privateKey).finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async _doInitialize(privateKey?: string): Promise<boolean> {
    try {
      if (privateKey) {
        this.privateKey = privateKey;
      } else {
        // Single app identity: the Nostr key is owned by identityService and
        // stored encrypted at rest (never as plaintext localStorage).
        await identityService.init();
        this.privateKey = identityService.getSecretKeyHex();
      }

      // ── FIX #2: compute key bytes once here ──────────────────────────────
      const cleanHex = this.privateKey!.replace(/^0x/i, '');
      this.privateKeyBytes = new Uint8Array(
        cleanHex.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16))
      );

      // x-only (BIP-340) public key, the same value identityService reports.
      this.publicKey = nostrTools.getPublicKey(this.privateKeyBytes);

      this.pool = new nostrTools.SimplePool();
      await this.connectToRelays();
      await this.loadUserProfile();

      // ── FIX #3: close stale subscriptions before re-subscribing ──────────
      this.closeSubscriptions();

      await this.subscribeToEvents();
      await this.subscribeToPresenceEvents();

      this.serviceInfo.healthCheck = async () => this.isConnected();
      this.serviceInfo.reconnect = async () => {
        this.isInitialized = false;
        return await this.initialize();
      };

      networkStateManager.registerService(this.serviceInfo);
      this.isInitialized = true;
      this.serviceInfo.isConnected = true;
      this.serviceInfo.isHealthy = true;
      networkStateManager.updateServiceStatus('nostr', true, true);

      this.emit('initialized', { publicKey: this.publicKey });
      return true;
    } catch (error) {
      console.warn('⚠️ Nostr init failed:', error);
      // Retry once after 15 seconds in case of transient network issues
      setTimeout(() => {
        if (!this.isInitialized) {
          console.log('📡 Retrying Nostr initialization...');
          this.initPromise = null;
          this.initialize().catch(() => {});
        }
      }, 15000);
      return false;
    }
  }

  // ── FIX #3: close subscriptions helper ───────────────────────────────────
  private closeSubscriptions(): void {
    if (this.eventSubscription) {
      try { this.eventSubscription.close(); } catch {}
      this.eventSubscription = null;
    }
    if (this.presenceSubscription) {
      try { this.presenceSubscription.close(); } catch {}
      this.presenceSubscription = null;
    }
  }

  private async connectToRelays(): Promise<void> {
    this.connectedRelays.clear();
    this.failedRelays.clear();

    const connectionPromises = this.defaultRelays.map(async (relayUrl) => {
      try {
        await Promise.race([
          this.pool!.ensureRelay(relayUrl),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 8000))
        ]);
        this.connectedRelays.add(relayUrl);
      } catch (error) {
        this.failedRelays.add(relayUrl);
        console.debug(`📡 Relay connection failed: ${relayUrl}`, error);
      }
    });

    await Promise.allSettled(connectionPromises);
  }

  private async loadUserProfile(): Promise<void> {
    try {
      const events = await this.pool!.querySync(
        this.getQueryRelays(),
        { kinds: [0], authors: [this.publicKey!], limit: 1 }
      );
      if (events.length > 0) this.emit('profileLoaded', JSON.parse(events[0].content));
    } catch {}
  }

  private async subscribeToEvents(): Promise<void> {
    const activeRelays = Array.from(this.connectedRelays);
    if (activeRelays.length === 0) return;

    // ── FIX #3: store subscription reference ──
    const since = Math.floor(Date.now() / 1000) - 3600; // last hour of history
    // nostr-tools 2.x: subscribeMany takes ONE filter. Several filters go
    // through subscribeMap as {url, filter} pairs, grouped into one REQ per relay.
    const filters = [
        // NIP-17 gift wraps carry a randomised created_at up to 2 days in the past.
        { kinds: [GIFT_WRAP_KIND], '#p': [this.publicKey!], since: since - 2 * 24 * 3600, limit: 100 },
        // Legacy NIP-04 DMs (receive-only, deprecated).
        { kinds: [4], '#p': [this.publicKey!], since, limit: 10 },
        { kinds: [1], '#t': ['xitchat'], since },
        { kinds: [42], since, limit: 20 },
        // Signed public mesh events bridged through relays (ephemeral kind).
        { kinds: [MESH_PUBLIC_KIND], '#t': ['xitchat'], since: Math.floor(Date.now() / 1000) - 60 }
    ];
    this.eventSubscription = this.pool!.subscribeMap(
      activeRelays.flatMap(url => filters.map(filter => ({ url, filter }))),
      {
        onevent: (event: any) => {
          if (event.kind === GIFT_WRAP_KIND) this.handleGiftWrap(event);
          else if (event.kind === MESH_PUBLIC_KIND) this.emit('meshEvent', event);
          else if (event.kind === 4) this.handleDirectMessage(event);
          else if (event.kind === 1) this.handleTaggedTextNote(event);
          else if (event.kind === 42) this.emit('channelMessageReceived', event);
        },
        onclose: (reasons: any) => {
          console.log('📡 Nostr subscription closed:', JSON.stringify(reasons));
        }
      }
    );
  }

  /** NIP-17: open a gift wrap addressed to us; the seal authenticates the sender. */
  private handleGiftWrap(event: SignedEvent): void {
    if (!this.privateKeyBytes) return;
    if (!this.seenWraps.add(event.id)) return;
    const dm = unwrapDirectMessage(event, this.privateKeyBytes);
    if (!dm) return;
    this.emit('messageReceived', {
      id: dm.id,
      from: dm.sender,
      content: dm.content,
      timestamp: new Date(dm.createdAt * 1000),
      type: 'direct',
      verified: true,
      protocol: 'nip17'
    });
  }

  /** @deprecated NIP-04 receive path kept only for messages from older clients. */
  private async handleDirectMessage(event: any): Promise<void> {
    try {
      const decrypted = await nostrTools.nip04.decrypt(
        this.privateKey!,
        event.pubkey,
        event.content
      );
      this.emit('messageReceived', {
        id: event.id,
        from: event.pubkey,
        content: decrypted,
        timestamp: new Date(event.created_at * 1000),
        type: 'direct',
        verified: true,
        protocol: 'nip04'
      });
    } catch {}
  }

  private handleTaggedTextNote(event: any): void {
    console.log(`[NOSTR] kind:1 from=${event.pubkey?.substring(0, 8)} own=${event.pubkey === this.publicKey} content_prefix=${event.content?.substring(0, 40)}`);
    // Don't filter own-pubkey for room/channel messages — if both devices share a key,
    // or if a sent message echoes back from the relay, dedup by message ID handles it downstream.
    // Only skip plain DM-style echoes (non-geohash content from self).
    if (event.pubkey === this.publicKey && !event.content?.startsWith('[GEOHASH:')) return;
    this.emit('messageReceived', {
      id: event.id,
      from: event.pubkey,
      content: event.content,
      timestamp: new Date(event.created_at * 1000),
      type: 'broadcast'
    });
  }

  // ── FIX #2: all send methods use this.privateKeyBytes — no recomputation ──

  /**
   * Private message over relays as a NIP-17 gift wrap (kind 1059). Relays see
   * only a random one-time key and the recipient tag — not the sender, the
   * real timestamp, or the content.
   */
  async sendDirectMessage(recipientPublicKey: string, content: string): Promise<boolean> {
    try {
      if (!this.privateKeyBytes || !this.pool || this.connectedRelays.size === 0) {
        console.warn('⚠️ Cannot send Nostr DM: Not ready');
        return false;
      }

      if (recipientPublicKey.startsWith('npub')) {
        const decoded = nostrTools.nip19.decode(recipientPublicKey as any);
        if ((decoded.type as unknown as string) === 'npub')
          recipientPublicKey = decoded.data as unknown as string;
      }
      recipientPublicKey = recipientPublicKey.replace(/^(nostr-|node-)/, '').toLowerCase();

      const wrap = wrapDirectMessage(this.privateKeyBytes, recipientPublicKey, content);
      return await this.publishSignedEvent(wrap);
    } catch (error) {
      console.error('❌ Failed to send Nostr DM:', error);
      return false;
    }
  }

  /**
   * Publish an already-signed event (a gift wrap or a public mesh event) as-is.
   * Used by the hybrid mesh router so the same event id travels on every transport.
   */
  async publishSignedEvent(event: SignedEvent): Promise<boolean> {
    if (!this.pool || this.connectedRelays.size === 0) return false;
    if (event.kind === GIFT_WRAP_KIND) this.seenWraps.add(event.id);
    try {
      await this.publishToRelays(event);
      return true;
    } catch (publishError: any) {
      if (this.isRelayPolicyError(publishError)) return true;
      console.warn('⚠️ Relay publish failed:', publishError?.message || publishError);
      return false;
    }
  }

  getSecretKeyBytes(): Uint8Array | null { return this.privateKeyBytes; }

  /**
   * Subscribe to one filter on the connected relays (nostr-tools 2.x takes a
   * single filter per subscribeMany call). Returns an unsubscribe function, or
   * null when no relay is connected yet.
   */
  subscribeFilter(filter: Record<string, any>, onevent: (event: SignedEvent) => void): (() => void) | null {
    if (!this.pool || this.connectedRelays.size === 0) return null;
    const sub = this.pool.subscribeMany(Array.from(this.connectedRelays), filter, {
      onevent: (event: any) => onevent(event as SignedEvent)
    });
    return () => { try { sub?.close?.(); } catch { /* already closed */ } };
  }

  async broadcastMessage(content: string): Promise<boolean> {
    try {
      if (!this.privateKeyBytes || !this.pool || this.connectedRelays.size === 0) {
        console.warn('⚠️ Cannot broadcast: Not ready');
        return false;
      }

      // Enforce 1-per-second rate limit for non-chat messages to avoid relay bans.
      // Room messages ([GEOHASH:] prefixed) are user actions — send immediately.
      if (!content.startsWith('[GEOHASH:')) {
        const now = Date.now();
        const elapsed = now - this.lastBroadcastTime;
        if (elapsed < this.BROADCAST_MIN_INTERVAL_MS) {
          await new Promise(r => setTimeout(r, this.BROADCAST_MIN_INTERVAL_MS - elapsed));
        }
      }
      this.lastBroadcastTime = Date.now();

      const event = nostrTools.finalizeEvent(
        { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [['t', 'xitchat']], content },
        this.privateKeyBytes
      );

      try {
        await this.publishToRelays(event);
        return true;
      } catch (publishError: any) {
        if (this.isRelayPolicyError(publishError)) {
          console.warn('⚠️ Some relays rejected broadcast (policy)');
          return true;
        }
        throw publishError;
      }
    } catch (error) {
      console.error('❌ Failed to broadcast Nostr message:', error);
      return false;
    }
  }

  async publishChannelMessage(channelId: string, content: string): Promise<boolean> {
    try {
      if (!this.privateKeyBytes || !this.pool) return false;
      const tags = channelId ? [['e', channelId]] : [];
      const event = nostrTools.finalizeEvent(
        { kind: 42, created_at: Math.floor(Date.now() / 1000), tags, content },
        this.privateKeyBytes
      );
      try {
        await this.publishToRelays(event);
        return true;
      } catch (publishError: any) {
        if (this.isRelayPolicyError(publishError)) return true;
        return false;
      }
    } catch { return false; }
  }

  async updateProfile(metadata: any): Promise<boolean> {
    try {
      if (!this.privateKeyBytes || !this.pool) return false;
      const event = nostrTools.finalizeEvent(
        { kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(metadata) },
        this.privateKeyBytes
      );
      await this.publishToRelays(event);
      return true;
    } catch { return false; }
  }

  async signData(data: string, timestamp: number): Promise<string> {
    if (!this.privateKeyBytes || !this.isInitialized) {
      throw new Error('Not initialized');
    }
    const msg = data + timestamp;
    const msgEncoded = new TextEncoder().encode(msg);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgEncoded);
    const hash = new Uint8Array(hashBuffer);
    const sig = await (secp256k1.schnorr as any).sign(hash, this.privateKeyBytes);
    return Array.from(sig as Uint8Array)
      .map((b: number) => (b < 16 ? '0' : '') + b.toString(16))
      .join('');
  }

  async verifyData(data: string, sig: string, pubkey: string, timestamp: number): Promise<boolean> {
    try {
      const msg = data + timestamp;
      const msgEncoded = new TextEncoder().encode(msg);
      const hashBuffer = await crypto.subtle.digest('SHA-256', msgEncoded);
      const hash = new Uint8Array(hashBuffer);
      const sigBytes = new Uint8Array(sig.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16)));
      const pubkeyBytes = new Uint8Array(pubkey.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16)));
      return await (secp256k1.schnorr as any).verify(sigBytes, hash, pubkeyBytes);
    } catch { return false; }
  }

  /** Coarse area (2-char geohash, ~1250 km) the presence subscription watches; '' = worldwide. */
  private presenceArea = '';

  /**
   * Watch presence for an area. `geohash` is the caller's own coarse
   * geohash; we subscribe on its 2-char prefix (neighbouring 3/4/5-char cells
   * differ more often than people expect, e.g. Johannesburg ke7 vs Pretoria
   * kek) and let the radar compute the real distance locally.
   */
  setPresenceArea(geohash?: string): void {
    const area = typeof geohash === 'string' ? geohash.toLowerCase().slice(0, 2) : '';
    const valid = /^[0123456789bcdefghjkmnpqrstuvwxyz]{2}$/.test(area) ? area : '';
    if (valid === this.presenceArea && this.presenceSubscription) return;
    this.presenceArea = valid;
    void this.subscribeToPresenceEvents();
  }

  private async subscribeToPresenceEvents(): Promise<void> {
    if (!this.pool || this.connectedRelays.size === 0) return;
    if (this.presenceSubscription) {
      try { this.presenceSubscription.close(); } catch {}
      this.presenceSubscription = null;
    }

    // nostr-tools 2.x: subscribeMany takes ONE filter.
    const since = Math.floor((Date.now() - PRESENCE_MAX_AGE_MS * 3) / 1000);
    const filter: any = { kinds: [this.PRESENCE_KIND], '#d': ['xitchat-presence'], since, limit: 200 };
    if (this.presenceArea) filter['#g'] = [this.presenceArea];

    this.presenceSubscription = this.pool.subscribeMany(
      Array.from(this.connectedRelays),
      filter,
      {
        onevent: (event: any) => this.handlePresenceEvent(event),
        onclose: (reasons: any) => {
          console.debug('📡 Presence subscription closed:', reasons);
        }
      }
    );
  }

  private handlePresenceEvent(event: any): void {
    if (!event || event.pubkey === this.publicKey) return;
    try {
      // SimplePool verifies signatures already; check again so nothing
      // unsigned can ever reach the radar if the pool config changes.
      if (!nostrTools.verifyEvent(event)) return;
      const seenAt = Number(event.created_at) * 1000;
      if (!Number.isFinite(seenAt) || Date.now() - seenAt > PRESENCE_MAX_AGE_MS || seenAt - Date.now() > 120_000) return;

      const data = JSON.parse(String(event.content || '{}')) || {};
      const handleRaw = typeof data.handle === 'string' ? data.handle : '';
      const handle = handleRaw.replace(/[^\w.@-]/g, '').slice(0, 32) || undefined;
      const geoRaw = typeof data.geohash === 'string' ? data.geohash.toLowerCase().slice(0, 5) : '';
      const geohash = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/.test(geoRaw) ? geoRaw : undefined;
      const caps = Array.isArray(data.caps) ? data.caps.filter((c: any) => PRESENCE_CAPS.has(c)) : [];
      const sighting: PresenceSighting = {
        pubkey: event.pubkey,
        handle: handle ? (handle.startsWith('@') ? handle : `@${handle}`) : undefined,
        geohash,
        caps,
        hidden: data.hidden === true,
        seenAt
      };

      if (!sighting.hidden) {
        const peer: NostrPeer = {
          id: event.pubkey,
          publicKey: event.pubkey,
          name: sighting.handle,
          lastSeen: new Date(seenAt),
          isConnected: true
        };
        this.peers.set(event.pubkey, peer);
        this.emit('peerUpdated', peer);
      } else {
        this.peers.delete(event.pubkey);
      }
      this.emit('presenceEvent', sighting);
    } catch {}
  }

  /**
   * Publish (replace) this user's presence. Tags carry the coarse area as
   * 'g' prefixes so others can filter by region without downloading the world.
   */
  async publishPresenceEvent(presenceData: NostrPresenceEvent): Promise<boolean> {
    try {
      if (!this.privateKeyBytes || !this.pool || this.connectedRelays.size === 0) return false;
      const geo = typeof presenceData.geohash === 'string'
        ? presenceData.geohash.toLowerCase().slice(0, 5).replace(/[^0123456789bcdefghjkmnpqrstuvwxyz]/g, '')
        : '';
      const content: NostrPresenceEvent = presenceData.hidden
        ? { hidden: true }
        : {
            handle: presenceData.handle,
            geohash: geo || undefined,
            caps: (presenceData.caps || []).filter(c => PRESENCE_CAPS.has(c))
          };
      const tags: string[][] = [['d', 'xitchat-presence'], ['t', 'xitchat']];
      if (!presenceData.hidden) {
        for (let i = 2; i <= geo.length; i++) tags.push(['g', geo.slice(0, i)]);
      }
      const event = nostrTools.finalizeEvent(
        {
          kind: this.PRESENCE_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: JSON.stringify(content)
        },
        this.privateKeyBytes
      );
      await this.publishToRelays(event);
      return true;
    } catch { return false; }
  }

  // ── FIX #4: searchUsers uses NIP-50 search where available ──────────────
  async searchUsers(query: string): Promise<NostrPeer[]> {
    if (!this.pool || !this.isConnected()) return [];
    try {
      const events = await this.pool.querySync(this.getQueryRelays(), {
        kinds: [0],
        search: query, // NIP-50 (supported by nos.lol, nostr.band, etc.)
        limit: 50
      });
      return events
        .map((event: any) => {
          try {
            const profile = JSON.parse(event.content);
            const q = query.toLowerCase();
            if (
              profile.name?.toLowerCase().includes(q) ||
              profile.display_name?.toLowerCase().includes(q) ||
              profile.nip05?.toLowerCase().includes(q)
            ) {
              return {
                id: event.pubkey,
                publicKey: event.pubkey,
                name: profile.name || profile.display_name,
                picture: profile.picture,
                about: profile.about,
                nip05: profile.nip05,
                lastSeen: new Date(event.created_at * 1000),
                isConnected: false
              };
            }
          } catch {}
          return null;
        })
        .filter((p: any) => p !== null) as NostrPeer[];
    } catch { return []; }
  }

  getPublicKey(): string | null { return this.publicKey; }
  getPeers(): NostrPeer[] { return Array.from(this.peers.values()); }
  getConnectionInfo() {
    return {
      healthy: this.isConnected(),
      connected: this.connectedRelays.size,
      relayCount: this.connectedRelays.size,
      failed: this.failedRelays.size,
      publicKey: this.publicKey
    };
  }

  async disconnect(): Promise<void> {
    this.closeSubscriptions();
    if (this.pool) this.pool.close(this.defaultRelays);
    this.connectedRelays.clear();
    this.isInitialized = false;
  }

  async retryFailedRelays(): Promise<void> { await this.connectToRelays(); }
  async healthCheck() {
    return { healthy: this.isConnected(), connected: this.connectedRelays.size, failed: this.failedRelays.size };
  }

  subscribe(event: string, callback: (data: any) => void): () => void {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(callback);
    return () => { this.listeners[event] = this.listeners[event].filter(l => l !== callback); };
  }

  private emit(event: string, data?: any): void {
    (this.listeners[event] || []).forEach(cb => { try { cb(data); } catch (e) { console.warn('[Nostr] emit handler error', e); } });
  }

  // ── Helper: relay policy error detection (DRY) ────────────────────────────
  private isRelayPolicyError(error: any): boolean {
    const msg = error?.message || String(error);
    return msg.includes('spam') || msg.includes('restricted') ||
      msg.includes('blocked') || msg.includes('Policy violated') ||
      msg.includes('web of trust') || msg.includes('replaced') ||
      msg.includes('newer event');
  }

  /**
   * nostr-tools v2 pool.publish() returns Promise<string>[] — one promise per relay.
   * Awaiting the raw array only resolves the array reference; each per-relay promise
   * runs fire-and-forget → unhandled rejections in logcat.
   * This helper settles all of them and throws only when every relay rejected AND
   * none of the failures are policy errors (which we treat as acceptable).
   */
  private async publishToRelays(event: any): Promise<void> {
    const perRelayPromises: Promise<string>[] = this.pool!.publish(this.getPublishRelays(), event);
    const results = await Promise.allSettled(perRelayPromises);
    const accepted = results.some(r => r.status === 'fulfilled');
    if (accepted) return;
    // All relays rejected — collect reasons
    const reasons = (results as PromiseRejectedResult[]).map(r => r.reason?.message || String(r.reason));
    throw new Error(reasons.join('; '));
  }
}

export const nostrService = new NostrService();
