// Hybrid Mesh Service - Bluetooth + WebRTC + Broadcast + WiFi P2P + Nostr
// Automatically chooses best available P2P method and combines them

import { workingBluetoothMesh, WorkingMeshNode } from './workingBluetoothMesh';
import { wifiP2P, WiFiPeer } from './wifiP2P';
import { nostrService, NostrPeer } from './nostrService';
import { broadcastMesh, BroadcastPeer } from './broadcastMesh';
import { realtimeRadar } from './realtimeRadar';
import { realTorService } from './realTorService';
import { realPowService } from './realPowService';
import { hybridMeshWebRTC as ablyWebRTC } from './ablyWebRTC';
import { networkStateManager } from './networkStateManager';
import { androidPermissions } from './androidPermissions';
import { presenceBeacon } from './presenceBeacon';
import { localMeshRelay } from './localMeshRelay';
import * as nostrTools from 'nostr-tools';
import { identityService } from './identityService';
import {
  DEFAULT_DM_TTL, GIFT_WRAP_KIND, MESH_PUBLIC_KIND, MeshFrame, SeenCache,
  encodeFrame, giftWrapRecipient, isPubkeyHex, parseFrame, signPublicEvent,
  unwrapDirectMessage, verifySignedEvent, wrapDirectMessage
} from './meshEnvelope';

export type MeshConnectionType = 'bluetooth' | 'webrtc' | 'broadcast' | 'wifi' | 'nostr' | 'relay';

export interface HybridMeshPeer {
  id: string;
  name: string;
  handle: string;
  connectionType: MeshConnectionType;
  isConnected: boolean;
  lastSeen: number;
  signalStrength?: number;
  capabilities: string[];
  serviceId?: string; // Original ID in the specific service
  pubkey?: string;    // Verified Nostr pubkey once the peer has signed something
  verified?: boolean; // true when this entry is keyed by a verified pubkey
}

export interface HybridMeshMessage {
  id: string;
  from: string;
  to: string;
  content: string;
  timestamp: number;
  connectionType: MeshConnectionType;
  encrypted: boolean;
  isBridged?: boolean;
  tor?: boolean;
  pow?: any;
  senderHandle?: string;
  senderName?: string;
  encryptedData?: any;
  direct?: boolean;   // true = arrived as a private (gift-wrapped) message
  verified?: boolean; // sender proven by signature
  signerPk?: string;
  imageUrl?: string;
  videoUrl?: string;
  replyTo?: { senderHandle: string; text: string };
}

class HybridMeshService {
  // Track active state of each service
  private activeServices = {
    bluetooth: false,
    webrtc: false,
    wifi: false,
    nostr: false,
    broadcast: false,
    local: false
  };

  private peers: Map<string, HybridMeshPeer> = new Map();
  private isInitialized = false;
  private listeners: { [key: string]: ((data: any) => void)[] } = {};
  private bridgeStats = { bridgedIn: 0, bridgedOut: 0 };
  private isBridgeEnabled = true;
  getDeviceCompatibility: any;

  // Envelope routing state
  private seen = new SeenCache(4000);
  private routes = new Map<string, Map<string, { type: MeshConnectionType; serviceId: string; lastSeen: number }>>();
  private storeForward = new Map<string, { raw: string; expires: number }>();
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private readonly STORE_FORWARD_MAX = 200;
  private readonly STORE_FORWARD_MS = 24 * 60 * 60 * 1000;
  private readonly PUBLIC_MAX_AGE_SEC = 15 * 60;
  private readonly PUBLIC_NOSTR_TYPES = new Set(['buzz_item']);

  private fallbackHandle(id?: string): string {
    const source = (id || 'peer').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const shortId = source.slice(0, 8) || 'peer';
    return `@${shortId}`;
  }

  private fallbackName(id?: string): string {
    const source = (id || 'peer').replace(/[^a-zA-Z0-9]/g, '');
    const shortId = source.slice(0, 8) || 'peer';
    return `Peer ${shortId}`;
  }

  private isLikelyNostrId(id?: string): boolean {
    if (!id) return false;
    return /^[0-9a-f]{64}$/i.test(id) || id.startsWith('npub');
  }

  /** Returns false for messages that should NOT be re-broadcast via hybridMesh's Nostr path */
  private isLikelyLocalNetworkAddress(id?: string): boolean {
    if (!id) return false;
    const ipv4 = /^(\d{1,3}\.){3}\d{1,3}$/;
    const mac = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
    return ipv4.test(id) || mac.test(id);
  }

  private getConnectedWifiServiceIds(): string[] {
    return Array.from(this.peers.values())
      .filter(p => p.connectionType === 'wifi' && p.isConnected && !!p.serviceId)
      .map(p => p.serviceId!);
  }

  private normalizePeerName(name: any, id: string): string {
    const text = typeof name === 'string' ? name.trim() : '';
    if (!text || /^unknown$/i.test(text) || /^null$/i.test(text)) {
      return this.fallbackName(id);
    }
    return text;
  }

  private normalizePeerHandle(handle: any, id: string): string {
    const text = typeof handle === 'string' ? handle.trim() : '';
    if (!text || /^@?unknown$/i.test(text) || /^@?null$/i.test(text)) {
      return this.fallbackHandle(id);
    }
    return text.startsWith('@') ? text : `@${text}`;
  }

  private updatePeerIdentityFromMessage(
    fromId: string,
    serviceId: string | undefined,
    senderHandle?: string,
    senderName?: string,
    connectionType: MeshConnectionType = 'bluetooth',
    isHello = false
  ): void {
    if (!fromId) return;
    const current = this.peers.get(fromId);
    if (isHello && current && serviceId && current.serviceId !== serviceId) {
      this.peers.set(fromId, { ...current, serviceId, connectionType, isConnected: true, lastSeen: Date.now() });
    }
    const normalizedHandle = senderHandle ? this.normalizePeerHandle(senderHandle, fromId) : undefined;
    const normalizedName = senderName ? this.normalizePeerName(senderName, fromId) : undefined;

    if (current) {
      const nextHandle = normalizedHandle || current.handle;
      const nextName = normalizedName || current.name;
      if (nextHandle !== current.handle || nextName !== current.name) {
        this.peers.set(fromId, { ...current, handle: nextHandle, name: nextName, lastSeen: Date.now() });
        this.notifyPeersUpdated();
      }
      return;
    }

    if (!normalizedHandle && !normalizedName) return;
    this.peers.set(fromId, {
      id: fromId,
      name: normalizedName || this.fallbackName(fromId),
      handle: normalizedHandle || this.fallbackHandle(fromId),
      connectionType,
      isConnected: true,
      lastSeen: Date.now(),
      capabilities: ['chat'],
      serviceId: serviceId || fromId,
      pubkey: isPubkeyHex(fromId) ? fromId : undefined,
      verified: isPubkeyHex(fromId)
    });
    this.notifyPeersUpdated();
  }

  async initialize(): Promise<MeshConnectionType[]> {
    console.log('--- HYBRID MESH INITIALIZE CALLED ---');
    try {
      // One identity for every transport; must be ready before anything is signed.
      await identityService.init();

      // ANDROID SERVERLESS: Focus on direct P2P connections only
      const isNativeAndroid = (window as any).Capacitor?.isNativePlatform() && (window as any).Capacitor?.getPlatform() === 'android';

      if (isNativeAndroid) {
        console.log('≡ƒô▒ Android: Starting TRUE serverless mesh (Bluetooth + WiFi Direct + Nostr)');
        // Request critical permissions for direct P2P
        console.log('≡ƒöÉ Requesting Android hardware permissions for direct P2P...');
        await androidPermissions.requestAllCriticalPermissions();
      } else {
        console.log('≡ƒîÉ Web: Using real mesh transports available in browser + Nostr');
      }

      // Keep native WiFi identity aligned with app profile for peer mapping.
      try {
        const handle = localStorage.getItem('xitchat_handle') || 'anon';
        const name = localStorage.getItem('xitchat_name') || handle || 'Anonymous';
        wifiP2P.setUserInfo(name, handle.startsWith('@') ? handle : `@${handle}`);
      } catch {
        // Non-fatal: discovery still works with fallback identity.
      }

      const initializedTypes: MeshConnectionType[] = [];

      // Start local-friendly transports first so offline chat becomes available quickly.
      const broadcastSuccess = await this.startBroadcastMesh();
      if (broadcastSuccess) initializedTypes.push('broadcast');

      // Start local mesh relay — this is the ONLY offline transport that works
      // between a laptop BROWSER and a mobile app (BLE/WiFi Direct are Android-only).
      const relaySuccess = await this.startLocalRelay();
      if (relaySuccess) initializedTypes.push('relay' as MeshConnectionType);

      // ANDROID SERVERLESS: prioritize direct local P2P on Android
      if (isNativeAndroid) {
        // 1. Start WiFi Direct (direct P2P - no server)
        console.log('≡ƒôí Starting WiFi Direct (serverless P2P)...');
        const wifiSuccess = await this.startWiFiP2P();
        console.log('Γ£à WiFi Direct P2P initialized:', wifiSuccess);
        if (wifiSuccess) initializedTypes.push('wifi');

        // 2. Start Bluetooth Mesh (direct P2P - no server)  
        console.log('≡ƒö╡ Starting Bluetooth Mesh (serverless P2P)...');
        const bluetoothSuccess = await this.startBluetooth();
        console.log('Γ£à Bluetooth Mesh P2P initialized:', bluetoothSuccess);
        if (bluetoothSuccess) initializedTypes.push('bluetooth');

        // 3. Start Nostr last as optional/global layer
        const nostrSuccess = await this.startNostr();
        if (nostrSuccess) initializedTypes.push('nostr');

        // NO WEBRTC ON ANDROID - It requires servers
        console.log('∩┐╜ Skipping WebRTC on Android (requires server - using true P2P instead)');
      } else {
        // Web: Nostr remains primary global layer
        const nostrSuccess = await this.startNostr();
        if (nostrSuccess) initializedTypes.push('nostr');

        // Web-only: Use WebRTC if configured
        console.log('≡ƒîÉ Web: Using WebRTC when configured...');
        const webrtcSuccess = await this.startWebRTC();
        if (webrtcSuccess) initializedTypes.push('webrtc');
      }

      this.isInitialized = true;
      void this.sendHello();
      if (this.helloTimer) clearInterval(this.helloTimer);
      this.helloTimer = setInterval(() => { void this.sendHello(); }, 30000);
      console.log('≡ƒöÑ SERVERLESS MESH INITIALIZATION COMPLETE ---', initializedTypes);
      console.log('≡ƒôí Active networks:', initializedTypes.join(', '));
      return initializedTypes;
    } catch (error) {
      console.error('Serverless mesh initialization failed:', error);
      return [];
    }
  }

  private async startLocalRelay(): Promise<boolean> {
    try {
      const success = await localMeshRelay.initialize();
      if (success) {
        this.activeServices.local = true;
        localMeshRelay.subscribe('messageReceived', (msg: any) => this.handleMessage('relay', msg));
        localMeshRelay.subscribe('peersUpdated', (peers: any[]) => {
          peers.forEach(p => this.updateSinglePeer({
            id: p.id,
            name: p.name || p.handle || 'Relay Peer',
            handle: p.handle || `@${p.id.slice(0, 8)}`,
            isConnected: true,
            lastSeen: p.joinedAt || Date.now(),
            capabilities: ['chat']
          }, 'relay'));
        });
        console.log('📡 Local mesh relay connected — offline cross-device chat enabled');
        return true;
      }
      // Even if initial probe fails, the relay client keeps retrying in background
      localMeshRelay.subscribe('connected', () => {
        this.activeServices.local = true;
        localMeshRelay.subscribe('messageReceived', (msg: any) => this.handleMessage('relay', msg));
        console.log('📡 Local mesh relay connected (late join)');
        this.notifyPeersUpdated();
      });
      return false;
    } catch (e) {
      console.debug('Local relay startup skipped:', e);
      return false;
    }
  }

  private async startBroadcastMesh(): Promise<boolean> {
    try {
      const success = await broadcastMesh.initialize();
      if (success) {
        this.activeServices.broadcast = true;
        broadcastMesh.subscribe('peersUpdated', (peers: BroadcastPeer[]) => this.updatePeers(peers, 'broadcast'));
        broadcastMesh.subscribe('messageReceived', (msg: any) => this.handleMessage('broadcast', msg));

        // Register with network state manager
        networkStateManager.registerService({
          name: 'broadcast',
          isConnected: true,
          isHealthy: true,
          lastCheck: Date.now(),
          reconnectAttempts: 0,
          maxReconnectAttempts: 1,
          reconnectDelay: 1000
        });

        return true;
      }
      return false;
    } catch (e) { return false; }
  }

  private async startWiFiP2P(): Promise<boolean> {
    try {
      const success = await wifiP2P.initialize();
      if (success) {
        this.activeServices.wifi = true;
        wifiP2P.startDiscovery();
        wifiP2P.subscribe('peerFound', (peer: WiFiPeer) => this.updateSinglePeer(peer, 'wifi'));
        wifiP2P.subscribe('messageReceived', (msg: any) => this.handleMessage('wifi', msg));
        return true;
      }
      return false;
    } catch (e) { return false; }
  }

  private nostrListenersAttached = false;

  private async startNostr(): Promise<boolean> {
    // Attach listeners once, regardless of whether relays are reachable yet,
    // so DMs are routed here even when Nostr connects later (e.g. App retry).
    if (!this.nostrListenersAttached) {
      this.nostrListenersAttached = true;
      nostrService.subscribe('initialized', () => { this.activeServices.nostr = true; });
      nostrService.subscribe('peerUpdated', (peer: NostrPeer) => this.updateSinglePeer(peer, 'nostr'));
      nostrService.subscribe('messageReceived', (msg: any) => this.handleMessage('nostr', msg));
      // Signed public mesh events that travelled via relays
      nostrService.subscribe('meshEvent', (ev: any) =>
        this.handleMessage('nostr', { from: ev?.pubkey, content: encodeFrame(ev, 0, 1) }));
    }
    try {
      if (nostrService.isConnected()) { this.activeServices.nostr = true; return true; }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        console.log('Offline detected: skipping Nostr startup for now');
        return false;
      }

      const success = await Promise.race<boolean>([
        nostrService.initialize(),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 8000))
      ]);
      if (success) {
        this.activeServices.nostr = true;
        return true;
      }
      console.log('Nostr startup timed out or unavailable; continuing with local mesh transports');
      return false;
    } catch (e) { return false; }
  }

  private async startBluetooth(): Promise<boolean> {
    try {
      const success = await workingBluetoothMesh.initialize();
      if (success) {
        this.activeServices.bluetooth = true;
        workingBluetoothMesh.subscribe('peersUpdated', (peers: WorkingMeshNode[]) => this.updatePeers(peers, 'bluetooth'));
        workingBluetoothMesh.subscribe('messageReceived', (msg: any) => this.handleMessage('bluetooth', msg));

        // Auto-start scanning if possible (on native platforms)
        workingBluetoothMesh.startScanning().catch(e => console.log('Bluetooth auto-scan skipped:', e));

        return true;
      }
      return false;
    } catch (e) { return false; }
  }

  private async startWebRTC(): Promise<boolean> {
    try {
      // This is the URL of the token endpoint (api/ably-token), NOT an Ably API key.
      // Never put a real Ably key in a VITE_ variable: it is bundled into the app.
      let authUrl = import.meta.env.VITE_ABLY_AUTH_URL as string | undefined;
      if (!authUrl && import.meta.env.VITE_ABLY_API_KEY) {
        console.warn('VITE_ABLY_API_KEY is deprecated; rename it to VITE_ABLY_AUTH_URL (token endpoint URL).');
        authUrl = import.meta.env.VITE_ABLY_API_KEY as string;
      }
      if (!authUrl) {
        console.debug('VITE_ABLY_AUTH_URL not set, WebRTC layer skipped');
        return false;
      }
      const success = await ablyWebRTC.initialize(authUrl);
      if (success) {
        this.activeServices.webrtc = true;
        ablyWebRTC.subscribe('messageReceived', (msg: any) => this.handleMessage('webrtc', msg));
        // Note: ablyWebRTC manages its own peers, but we could sync them here if needed
        return true;
      }
      return false;
    } catch (e) { return false; }
  }

  private updatePeers(servicePeers: any[], type: MeshConnectionType) {
    servicePeers.forEach(peer => this.updateSinglePeer(peer, type));
    this.notifyPeersUpdated();
  }

  private updateSinglePeer(peer: any, type: MeshConnectionType) {
    const peerId = peer.id || 'peer';
    const hybridPeer: HybridMeshPeer = {
      id: peerId,
      name: this.normalizePeerName(peer.name, peerId),
      handle: this.normalizePeerHandle(peer.handle, peerId),
      connectionType: type,
      isConnected: peer.isConnected !== undefined ? peer.isConnected : true,
      lastSeen: peer.lastSeen instanceof Date ? peer.lastSeen.getTime() : (peer.lastSeen || Date.now()),
      signalStrength: peer.signalStrength,
      capabilities: peer.capabilities || ['chat'],
      serviceId: peer.id
    };
    const previous = this.peers.get(peerId);
    if (previous?.pubkey) hybridPeer.pubkey = previous.pubkey;
    if (type === 'nostr' && isPubkeyHex(peerId)) { hybridPeer.pubkey = peerId; hybridPeer.verified = true; }
    this.peers.set(peerId, hybridPeer);

    // Newly reachable local peer: introduce ourselves with a signed hello and
    // hand over any messages we are carrying for others (store-and-forward).
    const isNewLink = hybridPeer.isConnected && (!previous || !previous.isConnected);
    if (isNewLink && type !== 'nostr' && hybridPeer.serviceId) {
      void this.sendHello({ type, serviceId: hybridPeer.serviceId });
      this.flushStoreForwardTo(type, hybridPeer.serviceId);
    }

    // CRITICAL: Add discovered peer to presence beacon for radar visibility
    if (hybridPeer.isConnected) {
      this.addPeerToPresenceBeacon(hybridPeer, type);
    }
  }

  private addPeerToPresenceBeacon(peer: HybridMeshPeer, connectionType: MeshConnectionType): void {
    try {
      // Ignore same-device BroadcastChannel peers for radar; they are not real nearby devices.
      if (connectionType === 'broadcast') return;

      // Convert hybrid mesh peer to presence beacon format
      const presencePeer = {
        pubkey: peer.id,
        device: 'mobile' as const,
        role: 'edge' as const,
        caps: [...(connectionType === 'bluetooth' ? ['bluetooth'] as const :
          connectionType === 'wifi' ? ['wifi'] as const :
            connectionType === 'nostr' ? ['nostr'] as const :
              ['broadcast'] as const)],
        rooms: ['global'],
        lastSeen: peer.lastSeen,
        ttl: 45, // 45 seconds TTL for mobile peers
        signalStrength: peer.signalStrength,
        geohash: '11001', // Default geohash for testing
        timestamp: Date.now()
      };

      // Add to presence beacon - this will trigger radar updates
      presenceBeacon.addExternalPeer(presencePeer);
      console.log(`≡ƒöù Added ${peer.handle} to presence beacon via ${connectionType}`);
    } catch (error) {
      console.debug('Failed to add peer to presence beacon:', error);
    }
  }

  // Public method to add external peers (from radar, etc.)
  public addExternalPeer(peer: Partial<HybridMeshPeer>, connectionType: MeshConnectionType) {
    const peerId = peer.id || 'peer';
    const hybridPeer: HybridMeshPeer = {
      id: peerId,
      name: this.normalizePeerName(peer.name, peerId),
      handle: this.normalizePeerHandle(peer.handle, peerId),
      connectionType: connectionType,
      isConnected: peer.isConnected !== undefined ? peer.isConnected : true,
      lastSeen: peer.lastSeen || Date.now(),
      signalStrength: peer.signalStrength,
      capabilities: peer.capabilities || ['chat'],
      serviceId: peer.serviceId || peer.id
    };
    this.peers.set(hybridPeer.id, hybridPeer);
    this.notifyPeersUpdated();
    console.log(`≡ƒöù External peer added to hybrid mesh: ${hybridPeer.handle} via ${connectionType}`);
  }

  private handleChatMessage(
    content: string,
    from: string,
    connectionType: MeshConnectionType,
    metadata?: {
      messageId?: string; timestamp?: number; senderHandle?: string; senderName?: string; encryptedData?: any;
      direct?: boolean; verified?: boolean; imageUrl?: string; videoUrl?: string; replyTo?: any;
    }
  ) {
    const hybridMessage: HybridMeshMessage = {
      id: metadata?.messageId || Math.random().toString(36).substr(2, 9),
      from: from,
      to: 'me',
      content: content,
      timestamp: metadata?.timestamp || Date.now(),
      connectionType: connectionType,
      encrypted: !!metadata?.encryptedData,
      encryptedData: metadata?.encryptedData,
      isBridged: false,
      senderHandle: metadata?.senderHandle,
      senderName: metadata?.senderName,
      direct: !!metadata?.direct,
      verified: !!metadata?.verified,
      signerPk: from,
      imageUrl: metadata?.imageUrl,
      videoUrl: metadata?.videoUrl,
      replyTo: metadata?.replyTo
    };

    // Update peer identity from message metadata (for both plain DMs and mesh_data messages)
    if (from && (metadata?.senderHandle || metadata?.senderName)) {
      this.updatePeerIdentityFromMessage(from, undefined, metadata.senderHandle, metadata.senderName, connectionType);
    }

    // Emit message for chat system to handle
    this.notifyListeners('messageReceived', hybridMessage);

    // ── RELIABILITY FIX: Handle specialized mesh signals (Buzz, Inventory, etc.) ──
    try {
      if (typeof content === 'string' && content.startsWith('{')) {
        const parsed = JSON.parse(content);
        if (parsed.type === 'buzz_item') {
          window.dispatchEvent(new CustomEvent('meshBuzzItem', { detail: { ...parsed.data, fromMesh: true } }));
        }
      }
    } catch {}

    console.debug(`[mesh] message from ${from.slice(0, 8)} via ${connectionType}`);
  }

  private tryParseJsonWithRecovery(raw: string): any | null {
    const text = (raw || '').trim();
    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch {
      // Some BLE packets arrive missing a trailing brace.
      if (text.startsWith('{') && !text.endsWith('}')) {
        try {
          return JSON.parse(`${text}}`);
        } catch {
          return null;
        }
      }
      return null;
    }
  }

  private extractWrappedContentFallback(raw: string): { content: string; metadata: any } | null {
    const match = raw.match(/"content":"((?:\\.|[^"\\])*)"/);
    if (!match) return null;

    try {
      const content = JSON.parse(`"${match[1]}"`);
      const metadata: any = {};
      const tsMatch = raw.match(/"timestamp":(\d+)/);
      const idMatch = raw.match(/"messageId":"([^"]+)"/);
      if (tsMatch) metadata.timestamp = Number(tsMatch[1]);
      if (idMatch) metadata.messageId = idMatch[1];
      return { content, metadata };
    } catch {
      return null;
    }
  }

  private isTransportControlPayload(content: string): boolean {
    const value = (content || '').trim();
    if (!value) return true;

    // Internal transport/control payloads should never render in user chat.
    if (
      value.startsWith('xitchat-broadcast-v1-') ||
      value.startsWith('xitchat-wifi:') ||
      value.startsWith('xitchat-economy-sync:')
    ) {
      return true;
    }

    return false;
  }

  // ── Envelope routing ─────────────────────────────────────────────────────

  /** Entry point for every transport. Only signed frames are trusted. */
  private handleMessage(connectionType: MeshConnectionType, message: any) {
    const raw = message?.content;
    const transportId = String(message?.from || '');

    const frame = parseFrame(raw);
    if (frame) {
      this.handleFrame(connectionType, transportId, frame);
      return;
    }

    if (connectionType === 'nostr') {
      // nostrService delivers DMs already opened and authenticated
      // (NIP-17 seal signature / relay-verified NIP-04). Public kind:1 notes
      // are handled by their own feature services (rooms, broadcast), not here.
      if (message?.type !== 'direct' || !isPubkeyHex(message?.from)) return;
      if (message.id && !this.seen.add(String(message.id))) return;
      this.processPayload('nostr', message.from, message.from, String(raw ?? ''), { direct: true, eventId: message.id });
      return;
    }

    // Unsigned payloads from local transports are no longer accepted: they
    // could claim any identity. Older app versions must update.
    if (typeof raw === 'string' && raw && !this.isTransportControlPayload(raw)) {
      console.debug(`[mesh] dropped unsigned payload via ${connectionType}`);
    }
  }

  private handleFrame(connectionType: MeshConnectionType, transportId: string, frame: MeshFrame) {
    const ev = frame.ev;
    if (!this.seen.add(ev.id)) return;          // duplicate or loop
    if (!verifySignedEvent(ev)) return;         // never process or relay forged events

    const me = identityService.getPublicKeySync();
    if (!me) return;

    if (ev.kind === GIFT_WRAP_KIND) {
      const recipient = giftWrapRecipient(ev);
      if (recipient === me) {
        let sk: Uint8Array;
        try { sk = identityService.getSecretKey(); } catch { return; }
        const dm = unwrapDirectMessage(ev, sk);
        if (!dm) return;
        if (!this.seen.add(dm.id)) return;      // same DM already arrived on another transport
        if (frame.hops === 0 && connectionType !== 'nostr') this.learnRoute(dm.sender, connectionType, transportId);
        this.processPayload(connectionType, dm.sender, transportId, dm.content, { direct: true, eventId: dm.id });
        return;
      }
      // Addressed to someone else: carry it onward (opaque to us).
      this.relayFrame(frame, connectionType, transportId);
      return;
    }

    if (ev.kind === MESH_PUBLIC_KIND) {
      if (ev.pubkey === me) return;
      const ageSec = Math.floor(Date.now() / 1000) - ev.created_at;
      if (ageSec > this.PUBLIC_MAX_AGE_SEC || ageSec < -300) return; // stale or replayed
      if (frame.hops === 0 && connectionType !== 'nostr') this.learnRoute(ev.pubkey, connectionType, transportId);
      this.processPayload(connectionType, ev.pubkey, transportId, ev.content, { direct: false, eventId: ev.id });
      this.relayFrame(frame, connectionType, transportId);
    }
  }

  /** Store-and-forward relay with TTL; the original signature travels unchanged. */
  private relayFrame(frame: MeshFrame, inType: MeshConnectionType, inTransportId: string) {
    if (!this.isBridgeEnabled || frame.ttl <= 0) return;
    const out = encodeFrame(frame.ev, frame.ttl - 1, frame.hops + 1);

    if (frame.ev.kind === GIFT_WRAP_KIND) this.rememberForForward(frame.ev.id, out);

    void this.floodLocal(out, inType === 'nostr' ? undefined : inTransportId).then(sent => {
      if (sent) this.bridgeStats.bridgedOut++;
    });

    // Gateway: a node with internet uplinks mesh traffic it carries. Gift wraps
    // are private by construction; public events only if allowlisted.
    if (inType !== 'nostr' && this.activeServices.nostr) {
      if (frame.ev.kind === GIFT_WRAP_KIND || this.isPublicBridgeType(this.innerTypeOf(frame.ev.content))) {
        void nostrService.publishSignedEvent(frame.ev).then(ok => { if (ok) this.bridgeStats.bridgedIn++; });
      }
    }
  }

  private rememberForForward(id: string, raw: string) {
    this.storeForward.set(id, { raw, expires: Date.now() + this.STORE_FORWARD_MS });
    if (this.storeForward.size > this.STORE_FORWARD_MAX) {
      const oldest = this.storeForward.keys().next().value;
      if (oldest !== undefined) this.storeForward.delete(oldest);
    }
  }

  /** Hand carried messages to a peer we just met (store-and-forward). */
  private flushStoreForwardTo(type: MeshConnectionType, serviceId: string) {
    const now = Date.now();
    for (const [id, item] of this.storeForward) {
      if (item.expires < now) { this.storeForward.delete(id); continue; }
      void this.sendRawVia(type, serviceId, item.raw);
    }
  }

  private learnRoute(pubkey: string, type: MeshConnectionType, serviceId: string) {
    if (!isPubkeyHex(pubkey) || !serviceId) return;
    let routes = this.routes.get(pubkey);
    if (!routes) { routes = new Map(); this.routes.set(pubkey, routes); }
    routes.set(`${type}:${serviceId}`, { type, serviceId, lastSeen: Date.now() });
    const transportPeer = this.peers.get(serviceId);
    if (transportPeer && transportPeer.id !== pubkey) {
      this.peers.set(serviceId, { ...transportPeer, pubkey });
    }
  }

  private getRoutes(pubkey: string): Array<{ type: MeshConnectionType; serviceId: string }> {
    const routes = this.routes.get(pubkey);
    if (!routes) return [];
    const cutoff = Date.now() - 5 * 60 * 1000;
    return Array.from(routes.values())
      .filter(r => r.lastSeen > cutoff)
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  /** Map any id the UI holds (pubkey, npub, nostr-/node- prefixed, transport id) to a pubkey. */
  resolvePubkey(targetId?: string): string | null {
    if (!targetId) return null;
    const stripped = targetId.replace(/^(nostr-|node-)/, '');
    if (isPubkeyHex(stripped.toLowerCase())) return stripped.toLowerCase();
    if (stripped.startsWith('npub')) {
      try {
        const decoded = nostrTools.nip19.decode(stripped as any);
        if ((decoded.type as unknown as string) === 'npub' && isPubkeyHex(decoded.data as any)) return decoded.data as unknown as string;
      } catch { /* not an npub */ }
    }
    const peer = this.peers.get(targetId) || Array.from(this.peers.values()).find(p => p.serviceId === targetId);
    return peer?.pubkey || null;
  }

  private async sendRawVia(type: MeshConnectionType, serviceId: string, raw: string): Promise<boolean> {
    try {
      switch (type) {
        case 'bluetooth': return this.activeServices.bluetooth ? await workingBluetoothMesh.sendMessage(serviceId, raw) : false;
        case 'wifi': return this.activeServices.wifi ? await wifiP2P.sendMessage(serviceId, raw) : false;
        case 'broadcast': return this.activeServices.broadcast ? await broadcastMesh.sendMessage(serviceId, raw) : false;
        case 'relay': return this.activeServices.local ? await localMeshRelay.sendMessage(raw) : false;
        case 'webrtc': return this.activeServices.webrtc ? await ablyWebRTC.sendMessage(raw, serviceId) : false;
        default: return false;
      }
    } catch {
      return false;
    }
  }

  /** Send a frame on every local transport (not Nostr). */
  private async floodLocal(raw: string, excludeServiceId?: string): Promise<boolean> {
    const attempts: Promise<boolean>[] = [];
    if (this.activeServices.broadcast) attempts.push(broadcastMesh.broadcastMessage(raw).then(() => true, () => false));
    if (this.activeServices.local) attempts.push(localMeshRelay.sendMessage(raw).catch(() => false));
    for (const p of this.peers.values()) {
      if (!p.isConnected || !p.serviceId || p.serviceId === excludeServiceId) continue;
      if (p.connectionType === 'wifi' && this.activeServices.wifi) attempts.push(wifiP2P.sendMessage(p.serviceId, raw).catch(() => false));
      if (p.connectionType === 'bluetooth' && this.activeServices.bluetooth) attempts.push(workingBluetoothMesh.sendMessage(p.serviceId, raw).catch(() => false));
    }
    if (this.activeServices.webrtc) attempts.push(ablyWebRTC.sendMessage(raw).catch(() => false));
    const results = await Promise.all(attempts);
    return results.some(Boolean);
  }

  private innerTypeOf(content: string): string | null {
    try {
      const outer = JSON.parse(content);
      if (typeof outer?.type === 'string') return outer.type;
      if (typeof outer?.content === 'string' && outer.content.startsWith('{')) {
        const inner = JSON.parse(outer.content);
        return typeof inner?.type === 'string' ? inner.type : null;
      }
    } catch { /* plain text */ }
    return null;
  }

  /** Only these public types may ever leave the local mesh for Nostr relays. */
  private isPublicBridgeType(type: string | null): boolean {
    return !!type && this.PUBLIC_NOSTR_TYPES.has(type);
  }

  private ttlForPublic(type: string | null, content: string): number {
    if (content.startsWith('[GEOHASH:')) return 3;
    if (!type) return 1;
    if (['hello', 'typing', 'location_update', 'game_move', 'game_invite', 'presence'].includes(type)) return 0;
    if (['buzz_item', 'mesh_data', 'marketplace_listing', 'marketplace_listing_updated', 'marketplace_listing_removed'].includes(type)) return 3;
    return 1;
  }

  private safeMediaUrl(url: unknown): string | undefined {
    if (typeof url !== 'string' || url.length > 60000) return undefined;
    if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) return url;
    if (/^data:video\/(mp4|webm);base64,[A-Za-z0-9+/=]+$/.test(url)) return url;
    if (/^https:\/\/[^\s"'<>]+$/.test(url)) return url;
    return undefined;
  }

  /** Signed "hello" so neighbours can bind our pubkey to the link they heard it on. */
  private async sendHello(target?: { type: MeshConnectionType; serviceId: string }) {
    try {
      await identityService.init();
      const handle = localStorage.getItem('xitchat_handle') || 'anon';
      const name = localStorage.getItem('xitchat_name') || handle;
      const payload = JSON.stringify({
        content: JSON.stringify({ type: 'hello', handle: handle.startsWith('@') ? handle : `@${handle}`, name }),
        timestamp: Date.now(),
        messageId: `hello-${Date.now()}`
      });
      const ev = signPublicEvent(identityService.getSecretKey(), payload);
      this.seen.add(ev.id);
      const raw = encodeFrame(ev, 0, 0);
      if (target) await this.sendRawVia(target.type, target.serviceId, raw);
      else await this.floodLocal(raw);
    } catch (e) {
      console.debug('[mesh] hello failed', e);
    }
  }

  /**
   * Send a payload.
   *  - With targetId: a NIP-17 gift wrap only the recipient can open, delivered
   *    on known routes, flooded through the mesh if no route is known, and
   *    published to Nostr relays when online. Never sent in the clear.
   *  - Without targetId: a signed PUBLIC mesh event (rooms, buzz, games…).
   *    Reaches Nostr only for allowlisted public types.
   */
  async sendMessage(
    content: string,
    targetId?: string,
    _legacyEncryptedData?: any,
    messageId?: string,
    media?: { imageUrl?: string; videoUrl?: string; replyTo?: { senderHandle?: string; text?: string } }
  ): Promise<boolean> {
    await identityService.init();
    const sk = identityService.getSecretKey();

    const myHandle = localStorage.getItem('xitchat_handle') || 'anon';
    const myName = localStorage.getItem('xitchat_name') || myHandle || 'Anonymous';
    const inner: Record<string, any> = {
      content,
      timestamp: Date.now(),
      messageId: messageId || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      senderHandle: myHandle.startsWith('@') ? myHandle : `@${myHandle}`,
      senderName: myName
    };
    const imageUrl = this.safeMediaUrl(media?.imageUrl);
    const videoUrl = this.safeMediaUrl(media?.videoUrl);
    if (imageUrl) inner.imageUrl = imageUrl;
    if (videoUrl) inner.videoUrl = videoUrl;
    if (media?.replyTo) inner.replyTo = media.replyTo;
    const payload = JSON.stringify(inner);

    if (targetId) {
      const recipient = this.resolvePubkey(targetId);
      if (!recipient) {
        console.warn('[mesh] private send refused: peer has no verified identity yet');
        this.notifyListeners('sendFailed', { messageId: inner.messageId, to: targetId, reason: 'unverified_peer' });
        return false;
      }

      const wrap = wrapDirectMessage(sk, recipient, payload);
      this.seen.add(wrap.id);
      const raw = encodeFrame(wrap, DEFAULT_DM_TTL, 0);

      let delivered = false;
      let via: MeshConnectionType | null = null;
      for (const route of this.getRoutes(recipient)) {
        if (await this.sendRawVia(route.type, route.serviceId, raw)) { delivered = true; via = via || route.type; }
      }
      if (!delivered) {
        // No direct link: let the mesh carry it, and keep a copy to hand to peers we meet later.
        if (await this.floodLocal(raw)) { delivered = true; via = 'relay'; }
        this.rememberForForward(wrap.id, encodeFrame(wrap, DEFAULT_DM_TTL - 1, 1));
      }
      if (this.activeServices.nostr) {
        const ok = await nostrService.publishSignedEvent(wrap);
        if (ok) { delivered = true; via = via || 'nostr'; }
      }

      if (delivered) this.notifyListeners('messageSent', { messageId: inner.messageId, to: recipient, connectionType: via });
      return delivered;
    }

    const ev = signPublicEvent(sk, payload);
    this.seen.add(ev.id);
    const type = this.innerTypeOf(payload);
    const raw = encodeFrame(ev, this.ttlForPublic(type, content), 0);
    const sentLocal = await this.floodLocal(raw);
    let sentNostr = false;
    if (this.activeServices.nostr && this.isPublicBridgeType(type)) {
      sentNostr = await nostrService.publishSignedEvent(ev);
    }
    return sentLocal || sentNostr;
  }

  /**
   * Interprets an AUTHENTICATED payload. `senderPubkey` always comes from a
   * verified signature (public mesh event, NIP-17 seal, or a relay-verified
   * Nostr DM) — never from fields inside the payload.
   */
  private processPayload(
    connectionType: MeshConnectionType,
    senderPubkey: string,
    transportId: string,
    rawContent: string,
    ctx: { direct: boolean; eventId?: string }
  ) {
    let content: any = rawContent;
    let metadata: any = { direct: ctx.direct, verified: true };
    const message = { from: senderPubkey, connectionType, direct: ctx.direct };

    try {
      if (typeof content !== 'string') {
        return;
      }

      if (this.isTransportControlPayload(content)) {
        return;
      }

      if (content.startsWith('{')) {
        const parsed = this.tryParseJsonWithRecovery(content);

        if (parsed && parsed.content !== undefined && parsed.timestamp !== undefined) {
          content = parsed.content;
          metadata = {
            direct: ctx.direct,
            verified: true,
            imageUrl: this.safeMediaUrl(parsed.imageUrl),
            videoUrl: this.safeMediaUrl(parsed.videoUrl),
            replyTo: parsed.replyTo && typeof parsed.replyTo === 'object'
              ? { senderHandle: String(parsed.replyTo.senderHandle || ''), text: String(parsed.replyTo.text || '').slice(0, 500) }
              : undefined,
            tor: parsed.tor,
            pow: parsed.pow,
            timestamp: parsed.timestamp,
            messageId: parsed.messageId,
            encryptedData: parsed.encryptedData,
            senderHandle: parsed.senderHandle,
            senderName: parsed.senderName
          };
        } else if (!parsed) {
          const recovered = this.extractWrappedContentFallback(content);
          if (recovered) {
            content = recovered.content;
            metadata = { ...recovered.metadata, direct: ctx.direct, verified: true };
          }
        }

        // Re-parse the inner content if it's JSON
        if (content.startsWith('{')) {
          const inner = this.tryParseJsonWithRecovery(content);
          if (!inner) throw new Error('Invalid inner mesh JSON payload');

          // Requests that act on our behalf or spend resources are only
          // accepted point-to-point (gift-wrapped), never from public broadcasts.
          const PRIVATE_ONLY = ['ai_request', 'ai_response', 'payment_request', 'payment_response', 'trade_request', 'trade_response', 'ack'];
          if (typeof inner.type === 'string' && PRIVATE_ONLY.includes(inner.type) && !ctx.direct) return;

          if (inner.type === 'mesh_data') {
            const payload = inner.payload;
            const meshType = payload?.type;
            const chatData = payload?.data;
            const chatMessage = chatData?.message ?? chatData;
            const senderHandle = chatMessage?.senderHandle || chatData?.participant?.handle;
            const senderName = chatData?.participant?.name;

            if (meshType === 'chat_message') {
              if (senderHandle || senderName) {
                this.updatePeerIdentityFromMessage(senderPubkey, transportId, senderHandle, senderName, connectionType);
              }

              const chatText =
                (typeof chatMessage?.text === 'string' && chatMessage.text) ||
                (typeof chatData?.text === 'string' && chatData.text) ||
                '';

              if (chatText) {
                this.handleChatMessage(chatText, senderPubkey, connectionType, {
                  direct: ctx.direct,
                  verified: true,
                  messageId: chatMessage?.id || payload?.id || metadata?.messageId,
                  timestamp: chatMessage?.timestamp || payload?.timestamp || metadata?.timestamp || Date.now(),
                  senderHandle,
                  senderName
                });
              }
            }

            window.dispatchEvent(new CustomEvent('meshDataReceived', {
              detail: { ...message, content: inner }
            }));
            return;
          }

          if (inner.type === 'hello') {
            // Signed identity announcement: binds this pubkey to the transport it arrived on.
            const handle = typeof inner.handle === 'string' ? inner.handle.slice(0, 40) : undefined;
            const name = typeof inner.name === 'string' ? inner.name.slice(0, 60) : undefined;
            this.updatePeerIdentityFromMessage(senderPubkey, transportId, handle, name, connectionType, true);
            return;
          }

          if (inner.type === 'buzz_item') {
            window.dispatchEvent(new CustomEvent('meshBuzzItem', {
              detail: inner.data
            }));
            return;
          }

          if (inner.type === 'location_update') {
            realtimeRadar.handleMeshLocationUpdate(inner.data);
            return;
          }
          if (inner.type === 'ai_request') {
            window.dispatchEvent(new CustomEvent('meshAIRequest', { detail: { ...inner.data, fromNode: senderPubkey } }));
            return;
          }
          if (inner.type === 'ai_response') {
            window.dispatchEvent(new CustomEvent('meshAIResponse', { detail: inner.data }));
            return;
          }
          if (inner.type === 'payment_request') {
            window.dispatchEvent(new CustomEvent('meshPaymentRequest', { detail: { ...inner.data, fromNode: senderPubkey } }));
            return;
          }
          if (inner.type === 'payment_response') {
            window.dispatchEvent(new CustomEvent('meshPaymentResponse', { detail: inner.data }));
            return;
          }
          if (inner.type === 'marketplace_listing') {
            window.dispatchEvent(new CustomEvent('meshMarketplaceListing', { detail: inner.data }));
            return;
          }
          if (inner.type === 'marketplace_listing_updated') {
            window.dispatchEvent(new CustomEvent('meshMarketplaceListingUpdated', { detail: inner.data }));
            return;
          }
          if (inner.type === 'marketplace_listing_removed') {
            window.dispatchEvent(new CustomEvent('meshMarketplaceListingRemoved', { detail: inner.data }));
            return;
          }
          if (inner.type === 'marketplace_request') {
            window.dispatchEvent(new CustomEvent('meshMarketplaceRequest', { detail: inner.data }));
            return;
          }
          if (inner.type === 'trade_request') {
            window.dispatchEvent(new CustomEvent('meshTradeRequest', { detail: { ...inner.data, fromNode: senderPubkey } }));
            return;
          }
          if (inner.type === 'trade_response') {
            window.dispatchEvent(new CustomEvent('meshTradeResponse', { detail: inner.data }));
            return;
          }
          if (inner.type === 'chat_message') {
            const text =
              (typeof inner.data === 'string' && inner.data) ||
              (typeof inner.data?.text === 'string' && inner.data.text) ||
              '';
            const senderHandle =
              (typeof inner.data?.senderHandle === 'string' && inner.data.senderHandle) ||
              (typeof inner.senderHandle === 'string' && inner.senderHandle) ||
              undefined;
            const senderName =
              (typeof inner.data?.senderName === 'string' && inner.data.senderName) ||
              (typeof inner.senderName === 'string' && inner.senderName) ||
              undefined;

            if (senderHandle || senderName) {
              this.updatePeerIdentityFromMessage(senderPubkey, transportId, senderHandle, senderName, connectionType);
            }

            if (!text) return;
            this.handleChatMessage(text, senderPubkey, connectionType, {
              ...metadata,
              senderHandle,
              senderName
            });
            return;
          }
          if (inner.type === 'ack' && inner.messageId) {
            this.notifyListeners('ackReceived', {
              messageId: inner.messageId,
              from: senderPubkey,
              timestamp: inner.timestamp || Date.now(),
              connectionType
            });
            return;
          }
          if (typeof inner.type === 'string') {
            // Do not treat control packets as user chat messages.
            return;
          }
        }
      }

      // Handle regular chat messages
      this.handleChatMessage(content, senderPubkey, connectionType, metadata);

    } catch (error) {
      console.error('Failed to parse hybrid mesh message:', error, content);
    }
  }

  getPeers(): HybridMeshPeer[] {
    // Hide raw transport entries (MAC/IP ids) once they've been bound to a verified pubkey entry.
    return Array.from(this.peers.values()).filter(p =>
      p.verified || !p.pubkey || !this.peers.has(p.pubkey));
  }
  getActiveServices() { return this.activeServices; }
  getConnectionInfo() {
    const status = networkStateManager.getStatus();
    return {
      isConnected: status.isOnline || status.activeServices.length > 0,
      activeServices: this.activeServices,
      peerCount: this.peers.size,
      initialized: this.isInitialized,
      overallHealth: status.overallHealth
    };
  }
  getBridgeStats() { return this.bridgeStats; }
  setBridgeEnabled(enabled: boolean) { this.isBridgeEnabled = enabled; }
  isConnectedToMesh() {
    return networkStateManager.hasAnyConnection() || Object.values(this.activeServices).some(s => s);
  }

  async refreshLocalMeshConnectivity(): Promise<void> {
    try {
      if (this.activeServices.wifi) {
        await wifiP2P.startDiscovery();
      }
    } catch (error) {
      console.debug('WiFi refresh skipped:', error);
    }

    try {
      if (this.activeServices.bluetooth) {
        await workingBluetoothMesh.startScanning();
      }
    } catch (error) {
      console.debug('Bluetooth refresh skipped:', error);
    }
  }

  subscribe(event: string, callback: (data: any) => void): () => void {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(callback);
    return () => { this.listeners[event] = this.listeners[event].filter(cb => cb !== callback); };
  }

  private notifyPeersUpdated(): void {
    const peers = this.getPeers();
    window.dispatchEvent(new CustomEvent('hybridPeersUpdated', { detail: peers }));
    this.notifyListeners('peersUpdated', peers);
  }

  private notifyListeners(event: string, data: any) {
    if (this.listeners[event]) this.listeners[event].forEach(callback => callback(data));
  }
}

export const hybridMesh = new HybridMeshService();




