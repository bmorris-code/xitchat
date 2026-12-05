import React, { useState, useEffect, useMemo } from 'react';
import { User } from '../types';
import { hybridMesh, HybridMeshPeer } from '../services/hybridMesh';
import { realtimeRadar, RadarPeer } from '../services/realtimeRadar';
import { presenceBeacon } from '../services/presenceBeacon';
import { contactPolicy } from '../services/contactPolicy';
import { getGeohashChannelsInstance, GeohashChannel } from '../services/geohashChannels';

const geohashChannels = getGeohashChannelsInstance();

interface MapViewProps {
  onUserSelect: (user: User) => void;
  userLocation: { lat: number, lng: number } | null;
}

type Transport = 'bluetooth' | 'wifi' | 'relay' | 'webrtc' | 'nostr';

/** One person on the radar. `id` is always their verified pubkey. */
interface RadarNode {
  id: string;
  handle: string;
  name: string;
  transport: Transport;
  isConnected: boolean;
  lastSeen: number;
  distanceLabel: string;
  proximity: number; // shared geohash prefix length; local links count as closest
}

const isPubkeyHex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const LOCAL_TRANSPORTS: Transport[] = ['bluetooth', 'wifi', 'relay', 'webrtc'];

const TRANSPORT_LABEL: Record<Transport, string> = {
  bluetooth: 'BLUETOOTH',
  wifi: 'WIFI',
  relay: 'LAN',
  webrtc: 'WEBRTC',
  nostr: 'INTERNET'
};

const timeAgo = (ts: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

const MapView: React.FC<MapViewProps> = ({ onUserSelect }) => {
  const [selected, setSelected] = useState<RadarNode | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [meshPeers, setMeshPeers] = useState<HybridMeshPeer[]>([]);
  const [radarPeers, setRadarPeers] = useState<RadarPeer[]>([]);
  const [nearbyChannels, setNearbyChannels] = useState<GeohashChannel[]>([]);
  const [myArea, setMyArea] = useState<string>(presenceBeacon.getCurrentGeohash() || '');
  const [visible, setVisible] = useState<boolean>(presenceBeacon.isRadarVisible());
  const [, setTick] = useState(0);

  useEffect(() => {
    setMeshPeers(hybridMesh.getPeers());
    setRadarPeers(realtimeRadar.getPeers());
    setNearbyChannels(geohashChannels.getNearbyChannels());

    const unsubs: Array<() => void> = [
      hybridMesh.subscribe('peersUpdated', (peers: HybridMeshPeer[]) => setMeshPeers(peers)),
      realtimeRadar.subscribe('peersUpdated', (peers: RadarPeer[]) => setRadarPeers(peers)),
      presenceBeacon.subscribe('geohashChanged', (g: string) => setMyArea(g || '')),
      presenceBeacon.subscribe('visibilityChanged', (v: boolean) => setVisible(!!v)),
      geohashChannels.subscribe('nearbyChannelsUpdated', (channels: GeohashChannel[]) => setNearbyChannels(channels))
    ];
    const onPolicy = () => setTick(t => t + 1);
    window.addEventListener('contactPolicyChanged', onPolicy);
    // Re-render every 30 s so "last seen" and expiry stay current.
    const timer = setInterval(() => setTick(t => t + 1), 30000);
    return () => {
      unsubs.forEach(u => { try { u(); } catch {} });
      window.removeEventListener('contactPolicyChanged', onPolicy);
      clearInterval(timer);
    };
  }, []);

  const nodes: RadarNode[] = useMemo(() => {
    const myPk = presenceBeacon.getMyPresence()?.pubkey?.toLowerCase();
    const byPk = new Map<string, RadarNode>();

    // 1. People seen via signed Nostr presence (internet, with coarse area).
    for (const p of radarPeers) {
      const pk = String(p.pubkey || p.id).toLowerCase();
      if (!isPubkeyHex(pk) || pk === myPk || contactPolicy.isBlocked(pk)) continue;
      byPk.set(pk, {
        id: pk,
        // A saved contact name wins over the handle someone announces.
        handle: contactPolicy.contactLabel(pk) || p.handle || `@${pk.slice(0, 8)}`,
        name: contactPolicy.contactLabel(pk) || p.name || p.handle || pk.slice(0, 8),
        transport: 'nostr',
        isConnected: true,
        lastSeen: p.lastSeen,
        distanceLabel: p.distanceLabel || 'unknown area',
        proximity: p.proximity || 0
      });
    }

    // 2. People on a direct local link whose key was verified by a signed
    //    hello. Unbound transport ids (MAC/IP/broadcast-…) are never shown.
    for (const p of meshPeers) {
      const transport = p.connectionType as Transport;
      if (!LOCAL_TRANSPORTS.includes(transport) || !p.isConnected) continue;
      const pk = (p.pubkey || (isPubkeyHex(p.id) ? p.id : '')).toLowerCase();
      if (!isPubkeyHex(pk) || pk === myPk || contactPolicy.isBlocked(pk)) continue;
      const prev = byPk.get(pk);
      byPk.set(pk, {
        id: pk,
        handle: prev?.handle || p.handle || `@${pk.slice(0, 8)}`,
        name: prev?.name || p.name || p.handle || pk.slice(0, 8),
        transport,
        isConnected: true,
        lastSeen: Math.max(prev?.lastSeen || 0, p.lastSeen || Date.now()),
        distanceLabel: 'right here (direct link)',
        proximity: 99
      });
    }

    return Array.from(byPk.values()).sort((a, b) => b.proximity - a.proximity || b.lastSeen - a.lastSeen);
  }, [radarPeers, meshPeers]);

  const nearby = nodes.filter(n => n.transport !== 'nostr');
  const online = nodes.filter(n => n.transport === 'nostr');
  const visibleChannels = nearbyChannels.filter(channel => geohashChannels.canViewChannel(channel));

  const toUser = (n: RadarNode): User => ({
    id: n.id, // verified pubkey: chats and DMs are keyed by it
    name: n.name,
    handle: n.handle,
    avatar: '/icon-192.png',
    mood: n.transport === 'nostr' ? `On the internet · ${n.distanceLabel}` : `Nearby via ${TRANSPORT_LABEL[n.transport]}`,
    moodEmoji: n.transport === 'nostr' ? '🌐' : '📡',
    status: 'Online'
  });

  const toggleVisible = async () => {
    const next = !visible;
    setVisible(next);
    await presenceBeacon.setRadarVisible(next);
  };

  // Ring radius (percent of the half-size) from proximity: closer = nearer the centre.
  const ringFor = (n: RadarNode) => {
    if (n.proximity >= 99) return 14;
    if (n.proximity >= 5) return 22;
    if (n.proximity >= 4) return 30;
    if (n.proximity >= 3) return 36;
    return 42;
  };

  const renderRow = (n: RadarNode) => (
    <div key={n.id} className="border border-[#00ff41]/25 p-3 md:p-2 bg-[#050505] flex items-center justify-between gap-2">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div className={`w-2 h-2 rounded-full flex-shrink-0 ${n.transport === 'nostr' ? 'bg-green-400' : 'bg-[#00ff41] animate-pulse'}`}></div>
        <div className="min-w-0">
          <p className="font-bold text-[#00ff41] text-sm md:text-xs truncate">
            {n.handle} <span className="opacity-40 font-normal">· {n.id.slice(0, 8)}</span>
          </p>
          <p className="text-[9px] opacity-50 lowercase truncate">
            {TRANSPORT_LABEL[n.transport]} · {n.distanceLabel} · {timeAgo(n.lastSeen)}
          </p>
        </div>
      </div>
      <button
        onClick={() => onUserSelect(toUser(n))}
        className="text-[8px] bg-[#00ff41] text-black px-3 py-2 md:px-2 md:py-1 rounded font-bold uppercase min-h-[36px] md:min-h-0 whitespace-nowrap hover:bg-[#00ff41]/80"
      >
        chat
      </button>
    </div>
  );

  return (
    <div className="flex-1 flex flex-col bg-black p-4 md:p-6 relative pt-safe animate-in fade-in duration-500 font-mono no-scrollbar">
      {/* Header */}
      <div className="flex justify-between items-start mb-4 md:mb-8 border-b border-[#004400] pb-4 gap-3">
        <div className="min-w-0">
          <h2 className="text-3xl font-bold glow-text truncate lowercase text-[#00ff41]">geohash/radar</h2>
          <p className="text-[#006600] text-[8px] md:text-[10px] mt-1 uppercase font-bold">
            AREA #{myArea ? myArea.toUpperCase() : 'UNKNOWN'} | NEARBY: {nearby.length} | INTERNET: {online.length} | CHANNELS: {visibleChannels.length}
          </p>
          <button
            onClick={toggleVisible}
            className={`mt-2 text-[9px] font-bold uppercase tracking-widest border px-2 py-1 ${visible ? 'border-[#00ff41]/50 text-[#00ff41]' : 'border-amber-500/50 text-amber-400'}`}
            title="Others see your handle and a ~5 km area, never your exact location"
          >
            {visible ? '● visible on radar (~5 km area)' : '○ hidden from radar'}
          </button>
        </div>
        <div className="flex gap-2 shrink-0">
          <button onClick={() => setViewMode('grid')} className={`terminal-btn px-4 py-1 text-[10px] lowercase ${viewMode === 'grid' ? 'active' : ''}`}>grid</button>
          <button onClick={() => setViewMode('list')} className={`terminal-btn px-4 py-1 text-[10px] lowercase ${viewMode === 'list' ? 'active' : ''}`}>list</button>
        </div>
      </div>

      {viewMode === 'grid' ? (
        <div className="flex-1 rounded border border-[#004400] relative overflow-hidden bg-[#00110011] shadow-[inset_0_0_50px_rgba(0,255,65,0.05)] min-h-[320px]">
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-full h-full opacity-10">
              <svg className="w-full h-full" viewBox="0 0 1000 1000" preserveAspectRatio="xMidYMid slice">
                <g stroke="currentColor" strokeWidth="1" fill="none">
                  {[...Array(10)].map((_, i) => (<line key={`v-${i}`} x1={i * 100} y1="0" x2={i * 100} y2="1000" />))}
                  {[...Array(10)].map((_, i) => (<line key={`h-${i}`} x1="0" y1={i * 100} x2="1000" y2={i * 100} />))}
                  <circle cx="500" cy="500" r="150" />
                  <circle cx="500" cy="500" r="300" />
                  <circle cx="500" cy="500" r="420" />
                </g>
              </svg>
            </div>
            <div className="absolute w-[1200px] h-[1200px] border border-current opacity-[0.05] rounded-full animate-[spin_10s_linear_infinite] bg-gradient-to-tr from-current to-transparent origin-center"></div>
          </div>

          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-20">
            <div className={`w-8 h-8 border-2 border-white ${visible ? 'bg-[#00BFFF] shadow-[0_0_20px_rgba(0,191,255,0.6)]' : 'bg-gray-600'}`}></div>
            <div className="absolute top-full mt-3 left-1/2 -translate-x-1/2 bg-black border border-[#00BFFF] px-3 py-1 text-[10px] font-black text-[#00BFFF] whitespace-nowrap uppercase tracking-wider">
              YOU{visible ? '' : ' (HIDDEN)'}
            </div>
          </div>

          {nodes.length === 0 && (
            <div className="absolute bottom-4 left-0 right-0 text-center text-[10px] opacity-40 lowercase px-4">
              no one on the radar yet. people appear here when they open xitchat nearby or in your region with "visible on radar" on.
            </div>
          )}

          {nodes.slice(0, 40).map((n, idx) => {
            const count = Math.min(nodes.length, 40);
            const angle = (idx / Math.max(count, 1)) * 2 * Math.PI - Math.PI / 2;
            const r = ringFor(n);
            const left = 50 + Math.cos(angle) * r;
            const top = 50 + Math.sin(angle) * r;
            const local = n.transport !== 'nostr';
            return (
              <div key={n.id} className="absolute -translate-x-1/2 -translate-y-1/2 z-10 transition-all duration-1000" style={{ left: `${left}%`, top: `${top}%` }}>
                <button onClick={() => setSelected(n)} className="group relative flex flex-col items-center" title={`${n.handle} · ${n.distanceLabel}`}>
                  <div className={`w-5 h-5 border-2 border-white ${local ? 'bg-[#00ff41] shadow-[0_0_15px_rgba(0,255,65,0.6)] animate-pulse' : 'bg-red-500 shadow-[0_0_12px_rgba(255,0,0,0.5)]'}`}></div>
                  <div className="mt-1 bg-black border border-current px-2 py-0.5 opacity-80 group-hover:opacity-100 whitespace-nowrap">
                    <p className={`text-[9px] font-black ${local ? 'text-[#00ff41]' : 'text-red-400'}`}>&lt;{n.handle}&gt;</p>
                  </div>
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex-1 rounded border border-[#004400] overflow-hidden bg-[#00110011]">
          <div className="p-4 space-y-8 overflow-y-auto max-h-full no-scrollbar">
            <div>
              <h3 className="text-sm font-bold text-[#00ff41] mb-1 uppercase tracking-wider">NEARBY_DIRECT ({nearby.length})</h3>
              <p className="text-[9px] opacity-40 mb-3 lowercase">bluetooth, wi-fi direct and lan: works without internet</p>
              {nearby.length === 0
                ? <div className="text-[10px] opacity-40 p-4 border border-[#004400] bg-black/20 lowercase">no one on a direct link right now.</div>
                : <div className="space-y-2">{nearby.map(renderRow)}</div>}
            </div>
            <div>
              <h3 className="text-sm font-bold text-green-400 mb-1 uppercase tracking-wider">ON_THE_INTERNET ({online.length})</h3>
              <p className="text-[9px] opacity-40 mb-3 lowercase">signed presence via nostr, closest first. areas are ~5 km cells, never exact locations.</p>
              {online.length === 0
                ? <div className="text-[10px] opacity-40 p-4 border border-green-400/20 bg-green-400/5 lowercase">no one in your region is visible right now.</div>
                : <div className="space-y-2">{online.map(renderRow)}</div>}
            </div>
          </div>
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-4">
        <div className="border border-[#004400] p-4 bg-[#00110011]">
          <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest mb-2">NEARBY_DIRECT</p>
          <p className="text-sm font-bold text-[#00ff41] uppercase">{nearby.length} on a direct link</p>
        </div>
        <div className="border border-[#004400] p-4 bg-[#00110011]">
          <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest mb-2">TOTAL_PEERS</p>
          <p className="text-sm font-bold text-white uppercase">{nodes.length} discovered</p>
        </div>
      </div>

      {selected && (
        <div className="absolute inset-0 bg-black bg-opacity-95 z-50 flex items-center justify-center p-4">
          <div className="bg-[#0a0a0a] border border-[#00ff41]/60 rounded-lg p-6 max-w-md w-full">
            <div className="flex items-center gap-4 mb-6">
              <div className="w-16 h-16 border border-[#00ff41]/60 rounded-full overflow-hidden">
                <img src="/icon-192.png" className="w-full h-full object-cover grayscale" alt="" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-lg font-bold text-[#00ff41] truncate">{selected.handle}</h3>
                <p className="text-[10px] opacity-50 break-all">key {selected.id.slice(0, 16)}…</p>
                <div className="flex items-center gap-2 mt-1 flex-wrap">
                  <span className="px-2 py-1 text-xs rounded bg-green-500/20 text-green-400">{TRANSPORT_LABEL[selected.transport]}</span>
                  <span className="text-xs opacity-50 lowercase">{selected.distanceLabel} · {timeAgo(selected.lastSeen)}</span>
                </div>
              </div>
            </div>
            <p className="text-[9px] opacity-40 mb-4 lowercase">
              handles are chosen by each user. verify someone with a safety number before trusting them.
            </p>
            <div className="space-y-3">
              <button
                onClick={() => { onUserSelect(toUser(selected)); setSelected(null); }}
                className="w-full font-bold py-3 px-4 rounded uppercase text-[10px] tracking-widest bg-[#00ff41] text-black"
              >
                Start Chat
              </button>
              <button
                onClick={() => setSelected(null)}
                className="w-full bg-gray-700 hover:bg-gray-600 text-white font-bold py-3 px-4 rounded uppercase text-[10px] tracking-widest"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default MapView;
