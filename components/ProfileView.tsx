
import React, { useState, useEffect } from 'react';
import { meshDataSync } from '../services/meshDataSync';
import { realTorService } from '../services/realTorService';
import { realPowService } from '../services/realPowService';
import { nostrService } from '../services/nostrService';
import { nip19 } from 'nostr-tools';
import { releaseInfo } from '../services/releaseInfo';
import { trustStore } from '../services/trustStore';
import { dataSaver, useDataSaver } from '../services/dataSaver';
import { contactPolicy, type ContactEntry } from '../services/contactPolicy';
import { downloadApk } from '../services/installFlow';

import { localMeshRelay } from '../services/localMeshRelay';
import { meshService, type MeshServiceStatus } from '../services/meshService';

interface ProfileViewProps {
  myHandle: string;
  setMyHandle: (val: string) => void;
  myAvatar: string;
  setMyAvatar: (val: string) => void;
  myMood: { text: string; emoji: string };
  setMyMood: (val: { text: string; emoji: string }) => void;
  uptime: number;
  balance: number;
  theme: 'green' | 'amber' | 'cyan' | 'red';
  setTheme: (theme: 'green' | 'amber' | 'cyan' | 'red') => void;
  onWipe: () => void;
  onSOS: () => void;
  onClose: () => void;
  onUplinkCoreChange?: (val: string) => void;
  installPrompt?: any;
  isInstalled?: boolean;
  onInstallApp?: () => void;
  onMessagePeer?: (peer: { pubkey: string; label?: string }) => void;
}

const ProfileView: React.FC<ProfileViewProps> = ({
  onMessagePeer,
  myHandle,
  setMyHandle,
  myAvatar,
  setMyAvatar,
  myMood,
  setMyMood,
  uptime,
  balance,
  theme,
  setTheme,
  onWipe,
  onSOS,
  onClose,
  onUplinkCoreChange,
  installPrompt,
  isInstalled,
  onInstallApp,
}) => {
  const [relayUrl, setRelayUrl] = useState('');
  const [relayConnected, setRelayConnected] = useState(false);
  const [relayClientId, setRelayClientId] = useState<string | null>(null);

  useEffect(() => {
    setRelayUrl(localMeshRelay.getRelayUrl() || '');
    setRelayConnected(localMeshRelay.isConnected());
    setRelayClientId(localMeshRelay.getClientId());

    const unsubConnected = localMeshRelay.subscribe('connected', ({ url }: { url: string }) => {
      setRelayUrl(url);
      setRelayConnected(true);
      setRelayClientId(localMeshRelay.getClientId());
    });
    const unsubDisconnected = localMeshRelay.subscribe('disconnected', () => {
      setRelayConnected(false);
      setRelayClientId(null);
    });

    return () => {
      unsubConnected();
      unsubDisconnected();
    };
  }, []);

  const handleUpdateRelay = () => {
    if (!relayUrl) return;
    localMeshRelay.setRelayUrl(relayUrl);
    alert('Relay URL updated. Attempting to connect...');
  };

  const isWeb = !(window as any).Capacitor?.isNativePlatform?.();
  const hasInstallPrompt = Boolean(installPrompt);
  const avatarInputRef = React.useRef<HTMLInputElement>(null);

  const [appearance, setAppearance] = useState<'system' | 'light' | 'dark'>('dark');
  const [pow, setPow] = useState(false);
  const [tor, setTor] = useState(false);
  const [uplinkCore, setUplinkCore] = useState('ghost');
  const [torStatus, setTorStatus] = useState<any>(null);
  const [powStats, setPowStats] = useState<any>(null);
  const [showNostrKeys, setShowNostrKeys] = useState(false);
  const [nostrKeys, setNostrKeys] = useState({ pub: '' });
  const npub = (() => {
    try { return /^[0-9a-f]{64}$/i.test(nostrKeys.pub) ? nip19.npubEncode(nostrKeys.pub.toLowerCase()) : ''; } catch { return ''; }
  })();
  // Added contacts and verified ones (verified = safety number checked).
  const [verifiedPeers, setVerifiedPeers] = useState<ContactEntry[]>([]);
  const dataSaverOn = useDataSaver();
  const [blockedKeys, setBlockedKeys] = useState<string[]>(() => contactPolicy.listBlocked());
  const [showVerifiedPeers, setShowVerifiedPeers] = useState(false);
  // Load saved uplink core from localStorage
  useEffect(() => {
    const savedUplinkCore = localStorage.getItem('xitchat_uplink_core');
    if (savedUplinkCore) {
      setUplinkCore(savedUplinkCore);
    }

    // Load Nostr keys
    setNostrKeys({
      pub: nostrService.getPublicKey() || ''
    });

    setVerifiedPeers(contactPolicy.listContacts());
  }, []);

  // Initialize TOR and POW services
  useEffect(() => {
    // Load TOR status
    setTor(realTorService.getTorEnabled());
    setTorStatus(realTorService.getStatus());

    // Load POW status
    setPow(realPowService.getPOWEnabled());
    setPowStats(realPowService.getStats());

    // Subscribe to TOR updates
    const unsubscribeTor = realTorService.subscribe('statusUpdated', (status) => {
      setTorStatus(status);
    });

    const unsubscribeTorEnabled = realTorService.subscribe('torEnabled', () => {
      setTor(true);
    });

    const unsubscribeTorDisabled = realTorService.subscribe('torDisabled', () => {
      setTor(false);
    });

    // Subscribe to POW updates
    const unsubscribePow = realPowService.subscribe('statsUpdated', (stats) => {
      setPowStats(stats);
    });

    const unsubscribePowEnabled = realPowService.subscribe('powEnabled', () => {
      setPow(true);
    });

    const unsubscribePowDisabled = realPowService.subscribe('powDisabled', () => {
      setPow(false);
    });

    return () => {
      unsubscribeTor();
      unsubscribeTorEnabled();
      unsubscribeTorDisabled();
      unsubscribePow();
      unsubscribePowEnabled();
      unsubscribePowDisabled();
    };
  }, []);

  // Sync profile changes to mesh network and Nostr
  useEffect(() => {
    const profileData = {
      handle: myHandle,
      avatar: myAvatar,
      mood: myMood,
      theme: theme,
      uplinkCore: uplinkCore,
      lastUpdated: Date.now()
    };

    // 1. Broadcast profile changes to local mesh
    meshDataSync.syncUserProfile(profileData);

    // 2. Sync to Nostr for cross-device real-time updates
    const syncToNostr = async () => {
      try {
        await nostrService.updateProfile({
          name: myHandle,
          picture: myAvatar,
          about: myMood.text,
          custom_fields: {
            emoji: myMood.emoji,
            theme: theme,
            uplinkCore: uplinkCore
          }
        });
      } catch (error) {
        console.debug('Profile sync to Nostr skipped:', error);
      }
    };

    const timeoutId = setTimeout(() => {
      syncToNostr().catch((error) => {
        console.debug('Debounced profile sync failed:', error);
      });
    }, 2000); // Debounce Nostr updates
    return () => clearTimeout(timeoutId);
  }, [myHandle, myAvatar, myMood, theme, uplinkCore]);

  // Background mesh (Android foreground service) — hidden on web/iOS
  const bgMeshSupported = meshService.isSupported();
  const [bgMesh, setBgMesh] = useState<MeshServiceStatus | null>(null);
  useEffect(() => {
    if (!bgMeshSupported) return;
    let alive = true;
    const refresh = () => meshService.status().then(st => { if (alive) setBgMesh(st); });
    refresh();
    const id = setInterval(refresh, 5000);
    return () => { alive = false; clearInterval(id); };
  }, [bgMeshSupported]);
  const handleBgMeshToggle = async (on: boolean) => {
    const st = on ? await meshService.start() : await meshService.stop();
    setBgMesh({ ...st, enabled: on });
  };

  // TOR toggle handler
  const handleTorToggle = async (enabled: boolean) => {
    try {
      if (enabled) {
        await realTorService.enableTor();
      } else {
        await realTorService.disableTor();
      }
    } catch (error) {
      console.error('Failed to toggle TOR:', error);
    }
  };

  const handlePowToggle = async (enabled: boolean) => {
    try {
      if (enabled) {
        await realPowService.enablePOW();
      } else {
        await realPowService.disablePOW();
      }
    } catch (error) {
      console.error('Failed to toggle POW:', error);
    }
  };

  const handleUplinkCoreChange = (coreId: string) => {
    setUplinkCore(coreId);
    localStorage.setItem('xitchat_uplink_core', coreId);
    if (onUplinkCoreChange) {
      onUplinkCoreChange(coreId);
    }
  };

  const uplinkCores = [
    { id: 'ghost', icon: 'fa-ghost', color: '#00ff41', label: 'Ghost' },
    { id: 'robot', icon: 'fa-robot', color: '#00ffff', label: 'Robot' },
    { id: 'mojie', icon: 'fa-face-smile', color: '#ffb000', label: 'Mojie' },
    { id: 'alien', icon: 'fa-user-astronaut', color: '#ff3131', label: 'Alien' },
    { id: 'signal', icon: 'fa-satellite-dish', color: '#00ff41', label: 'Signal' },
    { id: 'shield', icon: 'fa-shield-halved', color: '#00ff41', label: 'Shield' },
    { id: 'pulse', icon: 'fa-heart-pulse', color: '#ff3131', label: 'Pulse' },
    { id: 'node', icon: 'fa-network-wired', color: '#00ffff', label: 'Node' },
    { id: 'star', icon: 'fa-star', color: '#ffb000', label: 'Star' },
  ];

  const handleAvatarChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onloadend = () => {
        setMyAvatar(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    alert('Copied to clipboard!');
  };

  const themes: Array<{ id: 'green' | 'amber' | 'cyan' | 'red'; label: string; dotColor: string }> = [
    { id: 'green', label: 'MATRIX_GREEN', dotColor: 'bg-[#00ff41]' },
    { id: 'amber', label: 'AMBER_TERMINAL', dotColor: 'bg-[#ffb000]' },
    { id: 'cyan', label: 'CYBER_CYAN', dotColor: 'bg-[#00ffff]' },
    { id: 'red', label: 'ALERT_RED', dotColor: 'bg-[#ff3131]' },
  ];

  return (
    <div className="flex-1 p-4 sm:p-8 md:p-12 flex flex-col items-center overflow-y-auto bg-black no-scrollbar animate-in fade-in zoom-in-95 duration-300">
      <div className="max-w-md w-full space-y-10 pb-20 relative">

        {/* Header with Version and Close */}
        <div className="flex justify-between items-start mb-6">
          <div className="flex items-baseline gap-2">
            <h1 className="text-4xl font-bold text-current lowercase tracking-tighter">xitchat</h1>
            <span className="text-[10px] opacity-40 font-mono">v{releaseInfo.appVersion}</span>
          </div>
          <button
            onClick={onClose}
            className="text-current font-bold uppercase text-xs tracking-widest hover:opacity-70 transition-opacity"
          >
            Close
          </button>
        </div>

        {/* Profile Identity Card */}
        <div className="border border-current border-opacity-30 p-8 space-y-6 bg-[#050505] relative overflow-hidden shadow-[0_0_30px_rgba(0,0,0,0.5)]">
          <div className="flex justify-between items-start">
            <div
              className="w-20 h-20 border-2 border-current border-opacity-30 p-1 relative bg-black group cursor-pointer overflow-hidden shadow-[0_0_10px_rgba(0,255,65,0.1)]"
              onClick={() => avatarInputRef.current?.click()}
            >
              <img src={myAvatar} className="w-full h-full object-cover grayscale opacity-80 group-hover:opacity-100 transition-all" alt="" />
              <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-all">
                <i className="fa-solid fa-camera text-white"></i>
              </div>
              <div className="absolute -bottom-1 -right-1 text-3xl bg-black rounded-full p-1 border-2 border-current shadow-[0_0_10px_rgba(0,255,65,0.2)]">
                <i className={`fa-solid ${uplinkCores.find(c => c.id === uplinkCore)?.icon || 'fa-ghost'}`}
                  style={{ color: uplinkCores.find(c => c.id === uplinkCore)?.color || '#00ff41' }}></i>
              </div>
            </div>
            <input type="file" ref={avatarInputRef} className="hidden" accept="image/*" onChange={handleAvatarChange} />

            <div className="text-right flex-1 ml-6">
              <div className="flex items-center gap-2 justify-end mb-1">
                <span className="text-white opacity-40 text-[9px] uppercase font-bold tracking-widest">node:</span>
                <input
                  value={myHandle}
                  onChange={(e) => setMyHandle(e.target.value)}
                  className="text-right bg-transparent border-none outline-none text-lg font-bold uppercase tracking-tighter glow-text text-white w-full max-w-[120px] focus:text-current transition-colors"
                />
              </div>
              <p className="text-[9px] font-bold opacity-30 uppercase tracking-widest text-white/30">id: {nostrKeys.pub.substring(0, 8).toUpperCase()}</p>
            </div>
          </div>

          <div className="space-y-3">
            <p className="text-[9px] font-bold opacity-30 uppercase tracking-[0.3em] text-current">broadcast_signal</p>
            <div className="flex items-center gap-4 bg-[#080808] p-3 border border-current border-opacity-20">
              <span className="text-lg drop-shadow-[0_0_5px_currentColor]">{myMood.emoji}</span>
              <input
                value={myMood.text}
                onChange={(e) => setMyMood({ ...myMood, text: e.target.value })}
                className="bg-transparent border-none outline-none text-xs w-full text-white font-mono placeholder-white/10"
                placeholder="broadcast_status..."
              />
            </div>
          </div>
        </div >

        {/* Nostr Keys Section */}
        <div className="space-y-4 border-t border-current border-opacity-10 pt-10">
          <div className="flex justify-between items-center">
            <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#006600]">NOSTR_IDENTITY_KEYS</h4>
            <button
              onClick={() => setShowNostrKeys(!showNostrKeys)}
              className="text-[9px] uppercase font-bold text-current opacity-60 hover:opacity-100"
            >
              {showNostrKeys ? 'hide_keys' : 'show_keys'}
            </button>
          </div>

          {
            showNostrKeys && (
              <div className="space-y-4 animate-in slide-in-from-top-2 duration-300">
                <div className="bg-[#080808] border border-current border-opacity-20 p-4 space-y-2">
                  <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest text-white/40">public_key (npub)</p>
                  <div className="flex items-center gap-2">
                    <code className="text-[10px] text-white opacity-80 break-all flex-1">{npub || '…'}</code>
                    {npub && (
                      <button onClick={() => copyToClipboard(npub)} className="text-current hover:scale-110 transition-transform" title="Copy npub">
                        <i className="fa-solid fa-copy"></i>
                      </button>
                    )}
                  </div>
                  <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest text-white/40 pt-2">hex</p>
                  <div className="flex items-center gap-2">
                    <code className="text-[9px] text-white opacity-50 break-all flex-1">{nostrKeys.pub}</code>
                    <button onClick={() => copyToClipboard(nostrKeys.pub)} className="text-current hover:scale-110 transition-transform" title="Copy hex key">
                      <i className="fa-solid fa-copy"></i>
                    </button>
                  </div>
                </div>
                <p className="text-[9px] opacity-40 italic">Public key is shareable. Private keys are intentionally not exposed in-app.</p>
              </div>
            )}
        </div>

        {/* Verified Contacts */}
        <div className="space-y-4 border-t border-current border-opacity-10 pt-10">
          <div className="flex justify-between items-center">
            <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#006600]">CONTACTS</h4>
            <button
              onClick={async () => {
                const next = !showVerifiedPeers;
                setShowVerifiedPeers(next);
                if (next) setVerifiedPeers(contactPolicy.listContacts());
              }}
              className="text-[9px] uppercase font-bold text-current opacity-60 hover:opacity-100"
            >
              {showVerifiedPeers ? 'hide_list' : `show_list (${verifiedPeers.length})`}
            </button>
          </div>

          {showVerifiedPeers && (
            <div className="space-y-2 animate-in slide-in-from-top-2 duration-300">
              {verifiedPeers.length === 0 ? (
                <div className="bg-[#080808] border border-current border-opacity-20 p-4">
                  <p className="text-[10px] opacity-50">No contacts yet. Add people with an invite link or QR code.</p>
                  <p className="text-[9px] opacity-40 mt-2">
                    Verify peers from chat by tapping <span className="text-amber-300">UNKNOWN SENDER</span> → <span className="text-amber-300">VERIFY</span>.
                  </p>
                </div>
              ) : (
                verifiedPeers.map((peer) => (
                  <div key={peer.pubkey} className="bg-[#080808] border border-current border-opacity-20 p-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[10px] font-bold uppercase tracking-widest text-white/70 truncate">
                        {peer.label || `@${peer.pubkey.slice(0, 8)}`}{' '}
                        <span className={peer.verified ? 'text-[#00ff41]' : 'text-cyan-300'}>
                          [{peer.verified ? 'verified' : 'contact'}]
                        </span>
                      </p>
                      <p className="text-[9px] opacity-40 break-all">{peer.pubkey}</p>
                      <p className="text-[8px] opacity-30 uppercase tracking-widest mt-1">
                        {peer.verified ? 'safety number checked' : 'added: not verified yet'}
                        {peer.addedAt ? ` · ${new Date(peer.addedAt).toLocaleDateString()}` : ''}
                      </p>
                    </div>
                    <div className="flex gap-2 shrink-0">
                    {onMessagePeer && (
                      <button
                        onClick={() => onMessagePeer(peer)}
                        className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold"
                      >
                        message
                      </button>
                    )}
                    <button
                      onClick={async () => {
                        if (!confirm('Remove this contact?')) return;
                        contactPolicy.removeContact(peer.pubkey);
                        await trustStore.unverify(peer.pubkey);
                        setVerifiedPeers(contactPolicy.listContacts());
                      }}
                      className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold"
                    >
                      remove
                    </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {/* Blocked senders */}
        {blockedKeys.length > 0 && (
          <div className="space-y-3 border-t border-current border-opacity-10 pt-10">
            <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-red-500/70">BLOCKED ({blockedKeys.length})</h4>
            {blockedKeys.map((pk) => (
              <div key={pk} className="bg-[#080808] border border-red-500/20 p-3 flex items-center justify-between gap-3">
                <p className="text-[9px] opacity-50 break-all min-w-0">{pk}</p>
                <button
                  onClick={() => { contactPolicy.unblock(pk); setBlockedKeys(contactPolicy.listBlocked()); }}
                  className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold shrink-0"
                >
                  unblock
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Feature Highlights Section */}
        <div className="space-y-8 py-4 border-t border-current border-opacity-10 pt-10">
          <div className="flex items-start gap-5">
            <div className="mt-1 text-current w-6 text-center text-lg">
              <i className="fa-solid fa-satellite-dish"></i>
            </div>
            <div>
              <h3 className="text-current font-bold text-base tracking-tight mb-1">Real-time Nostr Sync</h3>
              <p className="text-[11px] opacity-60 leading-relaxed text-current">
                Your profile, status, and settings are synced across all your devices in real-time using the decentralized Nostr network.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-5">
            <div className="mt-1 text-current w-6 text-center text-lg">
              <i className="fa-solid fa-network-wired"></i>
            </div>
            <div>
              <h3 className="text-current font-bold text-base tracking-tight mb-1">Zero-Server Mesh</h3>
              <p className="text-[11px] opacity-60 leading-relaxed text-current">
                No central database. Your data lives on your device and is shared directly with peers or via decentralized relays.
              </p>
            </div>
          </div>
        </div >

        {/* Uplink Core Selection */}
        <div className="space-y-4">
          <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#006600]">UPLINK_CORE_SELECTION</h4>
          <div className="grid grid-cols-3 gap-3">
            {uplinkCores.map((core) => (
              <button
                key={core.id}
                onClick={() => handleUplinkCoreChange(core.id)}
                className={`flex flex-col items-center gap-2 p-3 border transition-all bg-[#080808] relative group ${uplinkCore === core.id
                  ? 'border-current shadow-[0_0_15px_rgba(0,255,65,0.1)]'
                  : 'border-current border-opacity-20 opacity-40 hover:opacity-100 hover:border-opacity-100'
                  }`}
              >
                <div className={`text-lg transition-all ${uplinkCore === core.id ? 'scale-110' : 'scale-100'
                  }`} style={{ color: core.color }}>
                  <i className={`fa-solid ${core.icon}`}></i>
                </div>
                <span className={`text-[8px] font-bold uppercase tracking-wider font-mono ${uplinkCore === core.id ? 'text-white' : 'text-white/40'
                  }`}>
                  {core.label}
                </span>
                {uplinkCore === core.id && (
                  <div className="absolute inset-0 bg-current opacity-[0.03] pointer-events-none rounded"></div>
                )}
              </button>
            ))}
          </div>
        </div >

        {/* Node Appearance Settings */}
        < div className="space-y-4" >
          <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#006600]">NODE_APPEARANCE</h4>
          <div className="grid grid-cols-2 gap-3">
            {themes.map((t) => (
              <button
                key={t.id}
                onClick={() => setTheme(t.id)}
                className={`flex items-center gap-4 p-4 border transition-all text-left bg-[#080808] relative group ${theme === t.id
                  ? 'border-[#00ff41] shadow-[0_0_15px_rgba(0,255,65,0.05)]'
                  : 'border-current border-opacity-20 opacity-40 hover:opacity-100 hover:border-opacity-100'
                  }`}
              >
                <div className={`w-3.5 h-3.5 rounded-full shrink-0 ${t.dotColor} ${theme === t.id ? 'shadow-[0_0_8px_currentColor] ring-2 ring-current ring-opacity-20' : 'opacity-40'
                  }`}></div>
                <span className={`text-[10px] font-bold uppercase tracking-wider font-mono ${theme === t.id ? 'text-white' : 'text-white/40'
                  }`}>
                  {t.label}
                </span>
                {theme === t.id && (
                  <div className="absolute inset-0 bg-current opacity-[0.03] pointer-events-none"></div>
                )}
              </button>
            ))}
          </div>
        </div >

        {/* Other Settings Sections */}
        < div className="space-y-10 border-t border-current border-opacity-10 pt-10" >

          {/* Appearance Section */}
          < div className="space-y-4" >
            <h4 className="text-[10px] font-bold opacity-40 uppercase tracking-[0.2em] text-current">appearance</h4>
            <div className="flex gap-3">
              {(['system', 'light', 'dark'] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => setAppearance(mode)}
                  className={`px-6 py-2 border border-current text-[11px] font-mono tracking-widest transition-all ${appearance === mode ? 'bg-white/10 text-white border-opacity-100' : 'opacity-40 border-opacity-30'
                    }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div >

          {/* Data saver */}
          <div className="space-y-4">
            <h4 className="text-[10px] font-bold opacity-40 uppercase tracking-[0.2em] text-current">data saver</h4>
            <div className="flex gap-3">
              {([false, true] as const).map(on => (
                <button
                  key={String(on)}
                  onClick={() => { dataSaver.setEnabled(on); }}
                  className={`px-6 py-2 border border-current text-[11px] font-mono tracking-widest transition-all ${dataSaverOn === on ? 'bg-white/10 text-white border-opacity-100' : 'opacity-40 border-opacity-30'}`}
                >
                  {on ? 'saver on' : 'saver off'}
                </button>
              ))}
            </div>
            <p className="text-[10px] opacity-40">When on, photos and videos only load when you tap them.</p>
          </div>

          {/* Background mesh (Android only) */}
          {bgMeshSupported && (
            <div className="space-y-4">
              <h4 className="text-[10px] font-bold opacity-40 uppercase tracking-[0.2em] text-current">keep mesh running in background</h4>
              <div className="flex gap-3">
                {([true, false] as const).map(on => (
                  <button
                    key={String(on)}
                    onClick={() => { handleBgMeshToggle(on); }}
                    aria-pressed={(bgMesh?.enabled ?? true) === on}
                    className={`px-6 py-2 border border-current text-[11px] font-mono tracking-widest transition-all ${(bgMesh?.enabled ?? true) === on ? 'bg-white/10 text-white border-opacity-100' : 'opacity-40 border-opacity-30'}`}
                  >
                    {on ? 'background on' : 'background off'}
                  </button>
                ))}
              </div>
              <p className="text-[10px] opacity-40">
                Keeps Bluetooth and Wi-Fi Direct connected with the screen off so nearby messages still arrive. Shows a quiet notification while running.
                {bgMesh?.running ? ` Active · ${bgMesh.nearby} nearby${bgMesh.waiting ? ` · ${bgMesh.waiting} waiting` : ''}.` : ''}
              </p>
            </div>
          )}

          {/* Proof of Work Section */}
          < div className="space-y-4" >
            <h4 className="text-[10px] font-bold opacity-40 uppercase tracking-[0.2em] text-current">proof of work</h4>
            <div className="flex gap-3">
              <button
                onClick={() => handlePowToggle(false)}
                className={`px-6 py-2 border border-current text-[11px] font-mono tracking-widest transition-all ${!pow ? 'bg-white/10 text-white border-opacity-100' : 'opacity-40 border-opacity-30'
                  }`}
              >
                pow off
              </button>
              <button
                onClick={() => handlePowToggle(true)}
                className={`px-6 py-2 border border-current text-[11px] font-mono tracking-widest transition-all ${pow ? 'bg-white/10 text-white border-opacity-100' : 'opacity-40 border-opacity-30'
                  }`}
              >
                pow on
              </button>
            </div>

            {/* POW Status Log */}
            {
              pow && (
                <div className="mt-6 p-4 bg-[#111111] border border-current border-opacity-10 rounded-lg font-mono text-[10px] leading-relaxed">
                  <p className="text-current opacity-80 mb-2">
                    POW Status: <span className="text-[#00ff41]">Mining</span>
                  </p>
                  <div className="opacity-40 space-y-1">
                    <p>Difficulty: {powStats?.currentDifficulty || 1}</p>
                    <p>Hash Rate: {powStats?.hashRate ? (powStats.hashRate / 1000).toFixed(2) : '0.00'} KH/s</p>
                    <p>Solved: {powStats?.solvedChallenges || 0}/{powStats?.totalChallenges || 0}</p>
                    <p>Avg Time: {powStats?.averageSolveTime ? (powStats.averageSolveTime / 1000).toFixed(2) : '0.00'}s</p>
                    {powStats?.lastSolution && (
                      <p>Last: {powStats.lastSolution.hash.substring(0, 16)}...</p>
                    )}
                  </div>
                </div>
              )
            }
          </div >

          {/* Network Section */}
          < div className="space-y-4" >
            <h4 className="text-[10px] font-bold opacity-40 uppercase tracking-[0.2em] text-current">network</h4>
            <div className="p-4 bg-[#111111] border border-amber-500/30 rounded-lg font-mono text-[10px] leading-relaxed text-amber-400/80">
              <p className="mb-2 uppercase tracking-widest font-bold">tor: not available</p>
              <p className="opacity-70">
                XitChat does not route traffic through Tor and does not hide your IP address from
                Nostr relays or nearby peers. Private messages are still end-to-end encrypted
                (NIP-17), so relays cannot read them or see who sent them.
              </p>
            </div>
          </div >
        </div >

        {/* System Actions */}
        < div className="pt-10 space-y-4 border-t border-current border-opacity-10" >
          {/* PWA Install Section */}
          {
            !isInstalled && isWeb && (
              <div className="mb-6 p-4 border border-[#00ff41] border-opacity-30 bg-[#00ff41]/5 rounded-lg">
                <div className="flex items-center gap-3 mb-3">
                  <i className="fa-solid fa-download text-[#00ff41] text-lg"></i>
                  <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#00ff41]">install_node</h4>
                </div>
                <p className="text-[11px] opacity-60 mb-4 text-current">
                  Install XitChat as a web app (PWA) on your home screen for instant access.
                </p>
                <button
                  onClick={hasInstallPrompt ? onInstallApp : () => window.location.href = releaseInfo.downloadPageUrl}
                  className="w-full bg-[#00ff41] text-black py-3 font-black uppercase text-xs tracking-[0.4em] hover:bg-[#00cc33] transition-all flex items-center justify-center gap-2"
                >
                  <i className="fa-solid fa-mobile-alt"></i>
                  {hasInstallPrompt ? 'Install Web App (PWA)' : 'Open PWA Install Help'}
                </button>
                {!hasInstallPrompt && (
                  <p className="text-[10px] opacity-50 mt-3 text-current">
                    If your browser does not show the install prompt, open the browser menu and choose Add to Home Screen or Install App.
                  </p>
                )}
              </div>
            )
          }

          {
            isInstalled && (
              <div className="mb-6 p-4 border border-current border-opacity-20 bg-[#050505] rounded-lg">
                <div className="flex items-center gap-3 mb-2">
                  <i className="fa-solid fa-check text-[#00ff41] text-lg"></i>
                  <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#00ff41]">node_installed</h4>
                </div>
                <p className="text-[11px] opacity-60 text-current">
                  XitChat is installed on your device. Launch from home screen for the best experience.
                </p>
              </div>
            )
          }

          <div className="grid grid-cols-2 gap-4 mb-6">
            <div className="border border-current border-opacity-10 p-4 bg-[#080808]">
              <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest mb-1 text-white/40">wallet</p>
              <p className="text-lg font-bold text-white glow-text">{balance} XC</p>
            </div>
            <div className="border border-current border-opacity-10 p-4 bg-[#080808]">
              <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest mb-1 text-white/40">uptime</p>
              <p className="text-lg font-bold text-white glow-text">{Math.floor(uptime / 60)}m</p>
            </div>
          </div>

          {/* Android APK Download Section */}
          {isWeb && (
          <div className="mb-6 p-4 border border-[#00ff41] border-opacity-30 bg-[#00ff41]/5 rounded-lg">
            <div className="flex items-center gap-3 mb-3">
              <i className="fa-solid fa-robot text-[#00ff41] text-lg"></i>
              <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-[#00ff41]">native_mesh_upgrade</h4>
            </div>
            <p className="text-[11px] opacity-60 mb-4 text-current">
              Download the Android APK to unlock high-performance Bluetooth and WiFi Direct mesh networking.
            </p>
            <button
              onClick={() => {
                console.log('📱 Downloading APK from:', releaseInfo.apkDownloadUrl);
                try {
                  // Method 1: Direct download
                  downloadApk();
                } catch (error) {
                  console.error('❌ Download failed:', error);
                  // Method 3: Final fallback
                  window.location.href = releaseInfo.downloadPageUrl;
                }
              }}
              className="w-full bg-current text-black py-3 font-black uppercase text-xs tracking-[0.4em] hover:opacity-90 transition-all flex items-center justify-center gap-2 no-underline"
              style={{ backgroundColor: theme === 'green' ? '#00ff41' : theme === 'amber' ? '#ffb000' : theme === 'cyan' ? '#00ffff' : '#ff3131' }}
            >
              <i className="fa-brands fa-android text-base"></i>
              Download Android APK v{releaseInfo.apkVersionLabel}
            </button>
          </div>
          )}

          {/* Local Mesh Relay Section */}
          <div className="mb-6 p-4 border border-current border-opacity-30 bg-[#050505] rounded-lg space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <i className={`fa-solid fa-server ${relayConnected ? 'text-[#00ff41]' : 'text-white/20'} text-lg`}></i>
                <h4 className="text-[10px] font-bold uppercase tracking-[0.3em] text-white/70">local_mesh_relay</h4>
              </div>
              <div className={`px-2 py-0.5 rounded text-[8px] font-bold uppercase tracking-widest ${relayConnected ? 'bg-[#112211] text-[#00ff41]' : 'bg-red-900/20 text-red-500/50'}`}>
                {relayConnected ? 'connected' : 'offline'}
              </div>
            </div>

            <div className="space-y-3">
              <div className="bg-black/40 border border-white/5 p-3 space-y-1">
                <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest text-white/40">mesh_client_id</p>
                <code className="text-[10px] text-white opacity-80 font-mono">{relayClientId || 'awaiting_connection...'}</code>
              </div>

              <div className="space-y-1.5">
                <p className="text-[8px] font-bold opacity-30 uppercase tracking-widest text-white/40">relay_uplink_url</p>
                <div className="flex gap-2">
                  <input
                    value={relayUrl}
                    onChange={(e) => setRelayUrl(e.target.value)}
                    placeholder="ws://localhost:4200"
                    className="flex-1 bg-black border border-white/10 px-3 py-2 text-[10px] text-white font-mono focus:border-current outline-none"
                  />
                  <button
                    onClick={handleUpdateRelay}
                    className="terminal-btn px-4 text-[10px] font-bold uppercase"
                  >
                    Set
                  </button>
                </div>
                <p className="text-[8px] opacity-30 italic">Used for browser-to-mobile chat without internet. Auto-discovers on localhost:4200.</p>
              </div>
            </div>
          </div>

          <button
            onClick={onSOS}
            className="w-full bg-red-900/40 border border-red-500 text-red-500 py-4 font-black uppercase text-xs tracking-[0.4em] hover:bg-red-500 hover:text-white transition-all"
          >
            emergency_sos
          </button>
          <a
            href="mailto:safety@xitchat.app?subject=Child%20Safety%20Report"
            className="block w-full border border-orange-500/30 text-orange-500/60 hover:text-orange-400 hover:border-orange-400 py-3 uppercase text-[10px] font-bold tracking-[0.2em] transition-all text-center"
          >
            report child safety concern
          </a>
          <button
            onClick={onWipe}
            className="w-full border border-red-500/20 text-red-500/50 hover:text-red-500 hover:border-red-500 py-3 uppercase text-[10px] font-bold tracking-[0.2em] transition-all"
          >
            wipe_node_identity (factory_reset)
          </button>
        </div>
      </div>
    </div>
  );
};

export default ProfileView;
