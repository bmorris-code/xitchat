import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { View, Chat, User, Message, Reaction } from './types';
import { INITIAL_CHATS } from './constants';
import { streamXitBotResponse, hybridAI } from './services/hybridAI';
import { meshDataSync } from './services/meshDataSync';
import { hybridMesh } from './services/hybridMesh';
import { meshService } from './services/meshService';
import { enhancedDiscovery } from './services/enhancedDiscovery';
import { realtimeRadar, RadarPeer } from './services/realtimeRadar';
import { presenceBeacon } from './services/presenceBeacon';
import { xcEconomy, XC_DISCLAIMER } from './services/xcEconomy';
import { realTorService } from './services/realTorService';
import { realPowService } from './services/realPowService';
import { realMarketplaceService } from './services/realMarketplaceService';
import { nostrService, NostrPeer } from './services/nostrService';
import { geohashChannels } from './services/geohashChannels';
import { messageACKService } from './services/messageACKService';
import { mobileLifecycle } from './services/mobileLifecycle';
import Sidebar from './components/Sidebar';
import ChatList from './components/ChatList';
import ChatWindow from './components/ChatWindow';
import MapView from './components/MapView';
import BuzzView from './components/BuzzView';
import RoomsView from './components/RoomsView';
import GamesView from './components/GamesView';
import Onboarding from './components/Onboarding';
import MarketplaceView from './components/MarketplaceView';
import ProfileView from './components/ProfileView';
import NodeShopView from './components/NodeShopView';
import QRDiscovery from './components/QRDiscovery';
import XCDashboard from './components/XCDashboard';
import GalleryView from './components/GalleryView';
import NativeFeaturesView from './components/NativeFeaturesView';
import TransmissionToast from './components/TransmissionToast';
import { handshakePersistence, HandshakeNode } from './services/handshakePersistence';
import { appUpdateService } from './services/appUpdateService';
import { persistChats, loadPersistedChats } from './services/chatPersistence';
import { defaultRoomsService } from './services/defaultRooms';
import { isStandalonePwa, type BeforeInstallPromptEvent } from './services/installFlow';
import { importContactInvite, parseInviteParamFromUrl } from './services/contactInvite';
import InvitePanel from './components/InvitePanel';
import { contactPolicy, SAFETY_EMAIL } from './services/contactPolicy';
import { displayHandle } from './services/displayName';
import { gameSession } from './services/games/gameSession';
import { resolveRecipient, roomIdFromName, cleanNick, loadSavedContacts, type ChatCommand } from './services/chatCommands';
import { nip19 } from 'nostr-tools';
import GemmaSetupView from './components/GemmaSetupView';
import {
  GEMMA_MODEL_URL,
  isGemmaSetupDone,
  getGemmaLocalStatus,
  initializeGemmaLocal
} from './services/gemma-local';
import { Capacitor } from '@capacitor/core';

const mapTransportForAck = (connectionType?: string): 'webrtc' | 'nostr' | 'bluetooth' | 'wifi' | 'presence' | 'relay' => {
  switch (connectionType) {
    case 'webrtc': return 'webrtc';
    case 'nostr': return 'nostr';
    case 'bluetooth': return 'bluetooth';
    case 'wifi': return 'wifi';
    default: return 'relay';
  }
};

const isSystemMessage = (text: any): boolean => {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    const protocolTypes = [
      'ack', 'sync_request', 'marketplace_request', 'public_key',
      'presence', 'handshake', 'ping', 'pong', 'mesh_sync',
      'node_info', 'routing_update', 'status_broadcast',
      'mesh_data', 'ai_request', 'ai_response', 'sync'
    ];
    if (protocolTypes.includes(parsed.type)) return true;
    if (parsed.content) {
      if (typeof parsed.content === 'object' && protocolTypes.includes(parsed.content.type)) return true;
      if (typeof parsed.content === 'string' && parsed.content.trim().startsWith('{')) {
        try {
          const nested = JSON.parse(parsed.content);
          if (protocolTypes.includes(nested.type)) return true;
        } catch {}
      }
    }
    const subObj = parsed.payload || parsed.data;
    if (subObj && typeof subObj === 'object' && protocolTypes.includes(subObj.type)) return true;
    return false;
  } catch {
    return false;
  }
};

const App: React.FC = () => {
  console.log('App component initializing...');

  const [view, setView] = useState<View>('chats');
  const [chats, setChats] = useState<Chat[]>(() => {
    const saved = loadPersistedChats();
    if (saved) {
      return saved.map((chat: Chat) => ({
        ...chat,
        messages: chat.messages.filter(msg => !isSystemMessage(msg.text))
      }));
    }
    return INITIAL_CHATS;
  });

  useEffect(() => {
    persistChats(chats);
  }, [chats]);

  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [isBooting, setIsBooting] = useState(true);
  const [bootLogs, setBootLogs] = useState<string[]>([]);
  const [showGemmaSetup, setShowGemmaSetup] = useState(false);
  const [theme, setTheme] = useState<'green' | 'amber' | 'cyan' | 'red'>('green');
  const [balance, setBalance] = useState(() => xcEconomy.getBalance());
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [transmissions, setTransmissions] = useState<Array<{ id: string, message: string, type: 'buzz' | 'chat' | 'system' | 'update', timestamp: number }>>([]);
  const [nostrConnected, setNostrConnected] = useState(false);
  const [nostrPeers, setNostrPeers] = useState<NostrPeer[]>([]);
  const [discoveredPeers, setDiscoveredPeers] = useState<any[]>([]);
  const [radarPeers, setRadarPeers] = useState<RadarPeer[]>([]);
  const [showQRDiscovery, setShowQRDiscovery] = useState(false);
  const [isRealMode, setIsRealMode] = useState(true);
  const [realTransportGuard, setRealTransportGuard] = useState<{ blocked: boolean; reason: string }>({
    blocked: false,
    reason: ''
  });
  const radarPeersRef = useRef<RadarPeer[]>([]);
  const activeChatIdRef = useRef<string | null>(null);
  const botRequestCounterRef = useRef(0);
  const processedInviteCodesRef = useRef<Set<string>>(new Set());
  const [botStreamState, setBotStreamState] = useState<{ active: boolean; provider: string }>({
    active: false,
    provider: 'auto'
  });

  console.log('App state initialized');

  useEffect(() => { radarPeersRef.current = radarPeers; }, [radarPeers]);
  useEffect(() => { activeChatIdRef.current = activeChatId; }, [activeChatId]);

  const handleIncomingContactInvite = useCallback(async (input: string) => {
    const inviteCode = parseInviteParamFromUrl(input);
    if (!inviteCode || processedInviteCodesRef.current.has(inviteCode)) return false;
    processedInviteCodesRef.current.add(inviteCode);
    try {
      const peer = await importContactInvite(input);
      window.dispatchEvent(new CustomEvent('newTransmission', {
        detail: { message: `CONTACT: ${peer.handle} added from invite link.`, type: 'system' }
      }));
      return true;
    } catch (error) {
      processedInviteCodesRef.current.delete(inviteCode);
      console.error('Failed to import contact invite:', error);
      return false;
    }
  }, []);

  // Multiplayer games listen for private invites/moves from app start.
  useEffect(() => { gameSession.start(); }, []);

  // XC Economy
  useEffect(() => {
    xcEconomy.awardDailyLogin();
    setBalance(xcEconomy.getBalance());
    const unsubscribe = xcEconomy.subscribe('balanceUpdated', (newBalance) => setBalance(newBalance));
    return unsubscribe;
  }, []);

  // Encryption: private messages are NIP-17 gift wraps signed and encrypted
  // with the single Nostr identity (services/identityService.ts), handled
  // inside hybridMesh/nostrService. No separate key exchange is needed.

  const totalUnread = useMemo(() => chats.reduce((acc, chat) => acc + (chat.unreadCount || 0), 0), [chats]);

  const setMessageDeliveryState = useCallback((
    messageId: string,
    deliveryStatus: Message['deliveryStatus'],
    deliveryDetail?: string
  ) => {
    if (!messageId || !deliveryStatus) return;
    setChats(prev => prev.map(chat => ({
      ...chat,
      messages: chat.messages.map(msg =>
        msg.id === messageId ? { ...msg, deliveryStatus, deliveryDetail } : msg
      )
    })));
  }, []);

  // MIME/chunk error → hard reload guard
  useEffect(() => {
    const handleChunkError = (event: ErrorEvent) => {
      const isChunkError = event.message && (
        event.message.includes('Failed to fetch dynamically imported module') ||
        event.message.includes('Importing a module script failed') ||
        event.message.includes('text/html')
      );
      if (isChunkError) {
        console.warn('♻️ New version detected. Reloading...');
        if (!sessionStorage.getItem('version-reload-lock')) {
          sessionStorage.setItem('version-reload-lock', 'true');
          setTimeout(() => sessionStorage.removeItem('version-reload-lock'), 5000);
          window.location.reload();
        }
      }
    };
    window.addEventListener('error', handleChunkError);
    return () => window.removeEventListener('error', handleChunkError);
  }, []);

  // PWA Install Detection
  useEffect(() => {
    setIsInstalled(isStandalonePwa());
    const handleBeforeInstallPrompt = (e: Event) => { e.preventDefault(); setInstallPrompt(e as BeforeInstallPromptEvent); };
    const handleAppInstalled = () => { setIsInstalled(true); setInstallPrompt(null); };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  useEffect(() => {
    void (async () => {
      const imported = await handleIncomingContactInvite(window.location.href);
      if (!imported) return;
      try {
        const currentUrl = new URL(window.location.href);
        if (currentUrl.searchParams.has('c')) {
          currentUrl.searchParams.delete('c');
          window.history.replaceState({}, document.title, `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
        }
      } catch {}
    })();
  }, [handleIncomingContactInvite]);

  useEffect(() => {
    let appUrlListener: { remove: () => Promise<void> } | null = null;
    void CapacitorApp.addListener('appUrlOpen', ({ url }) => {
      void handleIncomingContactInvite(url);
    }).then(listener => { appUrlListener = listener; });
    return () => { if (appUrlListener) void appUrlListener.remove(); };
  }, [handleIncomingContactInvite]);

  const handleInstallApp = async () => {
    if (!installPrompt) return;
    try {
      await installPrompt.prompt();
      const choiceResult = await installPrompt.userChoice;
      if (choiceResult.outcome === 'accepted') setIsInstalled(true);
      setInstallPrompt(null);
    } catch (error) {
      console.error('Install prompt failed:', error);
    }
  };

  // ── Radar ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    const radarUnsubscribers: Array<() => void> = [];

    const initializeRadar = async () => {
      try {
        const connected = await realtimeRadar.initialize();
        if (connected) {
          setIsRealMode(true);

          radarUnsubscribers.push(realtimeRadar.subscribe('peersUpdated', (peers) => {
            setRadarPeers(peers);

            // ── FIX #3: only push peers that are new or changed ──────────
            const existingMap = new Map(hybridMesh.getPeers().map(p => [p.id, p]));
            peers.forEach((peer: any) => {
              const existing = existingMap.get(peer.id);
              if (
                existing &&
                existing.isConnected === !!peer.isOnline &&
                existing.lastSeen === peer.lastSeen
              ) return; // skip — nothing changed

              // Radar presence does not guarantee a live direct transport route.
              // Prefer a known connected mesh transport for this peer; otherwise route via Nostr.
              const existingConnectedType =
                existing?.isConnected &&
                  (existing.connectionType === 'bluetooth' ||
                    existing.connectionType === 'wifi' ||
                    existing.connectionType === 'webrtc')
                  ? existing.connectionType
                  : null;
              const mappedType = existingConnectedType || 'nostr';

              hybridMesh.addExternalPeer({
                id: peer.id,
                name: peer.name,
                handle: peer.handle,
                isConnected: !!peer.isOnline,
                lastSeen: peer.lastSeen,
                signalStrength: peer.signalStrength,
                capabilities: Array.isArray(peer.capabilities) ? peer.capabilities : ['chat'],
                serviceId: peer.pubkey || peer.id
              }, mappedType as any);
            });
          }));

          radarUnsubscribers.push(realtimeRadar.subscribe('peerJoined', (peer) => {
            window.dispatchEvent(new CustomEvent('newTransmission', {
              detail: {
                message: `RADAR: ${peer.name} (${peer.handle}) joined zone ${peer.location?.geohash || 'UNKNOWN'}`,
                type: 'system'
              }
            }));
          }));

          radarUnsubscribers.push(realtimeRadar.subscribe('directMessage', (message) => {
            console.log('💬 Radar direct message:', message);
          }));
        } else {
          setIsRealMode(false);
        }
      } catch (error) {
        console.warn('⚠️ Real-time radar unavailable (Offline Mode active):', error);
        setIsRealMode(true);
      }
    };

    initializeRadar();
    return () => {
      radarUnsubscribers.forEach(u => u());
      realtimeRadar.destroy();
    };
  }, []);

  // ── Enhanced Discovery ────────────────────────────────────────────────────
  useEffect(() => {
    const initializeDiscovery = async () => {
      try {
        await enhancedDiscovery.startDiscovery();

        enhancedDiscovery.subscribe('peersUpdated', (peers) => {
          setDiscoveredPeers(peers);
        });

        enhancedDiscovery.subscribe('peerConnected', (peer) => {
          // ── FIX #1: defer handleOpenChat to break synchronous subscribe loop ──
          const newUser: User = {
            id: peer.id,
            name: peer.name,
            handle: peer.handle,
            avatar: '/icon-192.png',
            status: 'Online',
            mood: 'Connected via mesh discovery'
          };
          setTimeout(() => handleOpenChat(newUser), 0);
        });
      } catch (error) {
        console.error('❌ Failed to initialize enhanced discovery:', error);
      }
    };

    initializeDiscovery();
    return () => { enhancedDiscovery.stopDiscovery(); };
  }, []);

  // ── Hybrid Mesh ───────────────────────────────────────────────────────────
  useEffect(() => {
    const meshUnsubscribers: Array<() => void> = [];

    const initializeMesh = async () => {
      try {
        const initializedTypes = await hybridMesh.initialize();
        console.log('Hybrid mesh initialized with:', initializedTypes);

        const isNativeAndroid =
          (window as any).Capacitor?.isNativePlatform() &&
          (window as any).Capacitor?.getPlatform() === 'android';
        const hasRealLocalTransport =
          initializedTypes.includes('bluetooth') || initializedTypes.includes('wifi');

        if (isNativeAndroid && !hasRealLocalTransport) {
          setRealTransportGuard({ blocked: false, reason: 'Using Nostr for connectivity' });
        } else {
          setRealTransportGuard({ blocked: false, reason: '' });
        }

        // Keep BLE/Wi-Fi Direct alive in the background (Android foreground service).
        // Only once onboarding is done; native side also checks BLE permissions + the user toggle.
        if (hasRealLocalTransport && localStorage.getItem('xitchat_onboarded') === 'true') {
          meshService.startIfEnabled().catch(() => {});
        }

        handshakePersistence.startBackgroundMaintenance();

        meshUnsubscribers.push(hybridMesh.subscribe('messageReceived', (message) => {
          // Room channel messages are handled exclusively by geohashChannels — skip here
          // to prevent room messages from creating bogus DM chats.
          if (typeof message.content === 'string' && message.content.startsWith('[GEOHASH:')) return;

          const senderId = message.from || message.senderId;

          // Blocked senders are dropped before anything else: no chat, no ACK,
          // no typing indicator.
          if (senderId && senderId !== 'me' && contactPolicy.isBlocked(senderId)) return;

          if (message.type === 'typing' && senderId && senderId !== 'me') {
            setChats(prev => prev.map(c =>
              c.participant.id === senderId ? { ...c, isTyping: !!message.isTyping } : c
            ));
            return;
          }

          if (senderId && senderId !== 'me') {
            if (isSystemMessage(message.content)) {
              try {
                const parsed = JSON.parse(String(message.content));
                const sysType = parsed.type || (parsed.content && typeof parsed.content === 'string' && parsed.content.includes('"ack"') ? 'ack' : null);
                if (sysType === 'ack' || (typeof parsed.content === 'object' && parsed.content?.type === 'ack')) {
                  const ackObj = typeof parsed.content === 'object' ? parsed.content : JSON.parse(parsed.content);
                  if (ackObj?.messageId) {
                    messageACKService.markMessageDelivered(ackObj.messageId, senderId, mapTransportForAck(message.connectionType));
                  }
                }
              } catch {}
              return;
            }

            // Public (non-direct) mesh text is not a private message: never
            // let it create or enter a DM conversation.
            if (!message.direct) return;

            // Delivery receipts only go to contacts and accepted requests, so a
            // stranger cannot confirm that this account is live.
            if (message.id && contactPolicy.isAllowed(senderId)) {
              messageACKService.receiveMessage(message.id, senderId, message.content, mapTransportForAck(message.connectionType)).catch(() => {});
            }

            let handshakeType: 'bluetooth' | 'wifi' | 'global' = 'global';
            if (message.connectionType === 'bluetooth') handshakeType = 'bluetooth';
            else if (message.connectionType === 'wifi' || message.connectionType === 'broadcast') handshakeType = 'wifi';

            const handshakeNode = handshakePersistence.recordHandshake({
              id: senderId,
              name: message.senderName || 'Unknown Node',
              handle: displayHandle(senderId, message.senderHandle),
              avatar: '/icon-192.png',
              connectionType: handshakeType
            });

            setChats(prev => {
              const nextChats = [...prev];

              // Enhanced chat finding logic - try multiple matching strategies
              let targetIndex = -1;
              
              // 1. Try exact ID match
              targetIndex = nextChats.findIndex(c => c.participant.id === senderId);
              
              // 2. Try nostr-prefixed ID match (chats store `nostr-<pubkey>` but messages arrive with raw pubkey)
              if (targetIndex === -1) {
                targetIndex = nextChats.findIndex(c => 
                  c.participant.id === `nostr-${senderId}` ||
                  c.participant.id === `node-${senderId}` ||
                  c.participant.id.replace('nostr-', '') === senderId ||
                  c.participant.id.replace('node-', '') === senderId
                );
              }

              // Chats are matched ONLY by verified pubkey. Handles are display
              // names and can be claimed by anyone, so they are never used to
              // route or merge conversations.

              if (targetIndex === -1) {
                // Create new chat if no existing match found
                const radarPeer = radarPeersRef.current.find(p => p.id === senderId);
                const meshPeer = hybridMesh.getPeers().find(p => p.id === senderId);
                const participantId = senderId;
                const participantHandle = displayHandle(senderId, message.senderHandle || radarPeer?.handle || meshPeer?.handle);
                const participantName =
                  message.senderName || radarPeer?.name || meshPeer?.name || 'Unknown Node';

                const newChat: Chat = {
                  id: Math.random().toString(36).substr(2, 9),
                  type: 'private',
                  participant: {
                    id: participantId,
                    name: participantName,
                    handle: participantHandle,
                    avatar: radarPeer?.avatar || '/icon-192.png',
                    status: radarPeer?.isOnline ? 'Online' : 'Away',
                    mood: 'Connected via mesh',
                    moodEmoji: 'RAD',
                    reputation: 800,
                    distance: radarPeer?.distance || 0
                  },
                  messages: [],
                  lastMessage: '',
                  unreadCount: 0,
                  // Strangers go to Message Requests until the user accepts.
                  isRequest: !contactPolicy.isAllowed(senderId)
                };
                nextChats.unshift(newChat);
                targetIndex = 0;
              }

              const targetChat = nextChats[targetIndex];
              const newMessage: Message = {
                id: message.id || Math.random().toString(36).substr(2, 9),
                senderId,
                senderHandle: displayHandle(senderId, message.senderHandle || targetChat.participant.handle),
                text: message.content,
                timestamp: message.timestamp || Date.now(),
                imageUrl: message.imageUrl,
                videoUrl: message.videoUrl,
                replyTo: message.replyTo,
                signerPk: message.signerPk || senderId,
                // "Verified" means a contact the user added, not merely a valid
                // signature: every accepted message is signed, strangers included.
                verified: contactPolicy.isVerified(senderId),
                via: message.connectionType
              };

              if (targetChat.messages.some(m => m.id === newMessage.id)) return nextChats;

              nextChats[targetIndex] = {
                ...targetChat,
                isEncrypted: true,
                participant: {
                  ...targetChat.participant,
                  id: senderId || targetChat.participant.id,
                  // A saved contact name wins over the handle the sender claims.
                  name: contactPolicy.contactLabel(senderId) || message.senderName || targetChat.participant.name,
                  handle: displayHandle(senderId, message.senderHandle || targetChat.participant.handle)
                },
                messages: [...targetChat.messages, newMessage],
                lastMessage: message.content,
                unreadCount: activeChatIdRef.current === targetChat.id || senderId === 'xit-bot'
                  ? targetChat.unreadCount
                  : targetChat.unreadCount + 1
              };
              return nextChats;
            });

            window.dispatchEvent(new CustomEvent('newTransmission', {
              detail: contactPolicy.isAllowed(senderId)
                ? { message: `📡 MESSAGE: ${handshakeNode.handle} via ${message.connectionType}`, type: 'message' }
                : { message: 'MESSAGE REQUEST: new message from an unknown sender', type: 'system' }
            }));
          }
        }));

        meshUnsubscribers.push(hybridMesh.subscribe('messageSent', (event: any) => {
          if (!event?.messageId) return;
          setMessageDeliveryState(event.messageId, 'delivered', event.connectionType || 'mesh');
          if (event.to) messageACKService.markMessageDelivered(event.messageId, event.to, mapTransportForAck(event.connectionType));
        }));

        meshUnsubscribers.push(hybridMesh.subscribe('ackReceived', (ack: any) => {
          if (!ack?.messageId) return;
          messageACKService.markMessageDelivered(ack.messageId, ack.from || 'unknown', mapTransportForAck(ack.connectionType));
        }));

        meshUnsubscribers.push(hybridMesh.subscribe('peersUpdated', (peers) => {
          peers.forEach((peer: any) => handshakePersistence.updateLastSeen(peer.id));
        }));

      } catch (error) {
        console.error('Failed to initialize hybrid mesh:', error);
        const isNativeAndroid =
          (window as any).Capacitor?.isNativePlatform() &&
          (window as any).Capacitor?.getPlatform() === 'android';
        if (isNativeAndroid) {
          setRealTransportGuard({
            blocked: true,
            reason: 'Mesh initialization failed. Verify Bluetooth/WiFi permissions and restart app.'
          });
        }
      }
    };

    initializeMesh();
    return () => {
      meshUnsubscribers.forEach(u => { try { u(); } catch {} });
      handshakePersistence.stopBackgroundMaintenance();
    };
  }, []);

  // ACK retry wiring
  useEffect(() => {
    const unsubSend = messageACKService.subscribe('sendMessage', async (event) => {
      try {
        if (!event?.to || !event?.content) return;
        if (event.transportLayer === 'nostr' && nostrService.isValidRecipientKey(event.to)) {
          const success = await nostrService.sendDirectMessage(event.to, event.content);
          if (success && event.messageId) messageACKService.markMessageDelivered(event.messageId, event.to, 'nostr');
          return;
        }
        await hybridMesh.sendMessage(event.content, event.to, undefined, event.messageId);
      } catch (error) { console.error('ACK retry send failed:', error); }
    });

    const unsubAck = messageACKService.subscribe('sendACK', async (event) => {
      try {
        const ack = event?.ack;
        if (!ack?.to || !ack?.messageId) return;
        const payload = JSON.stringify({ type: 'ack', messageId: ack.messageId, timestamp: ack.timestamp });
        if (nostrConnected && nostrService.isValidRecipientKey(ack.to)) {
          await nostrService.sendDirectMessage(ack.to, payload);
        } else {
          await hybridMesh.sendMessage(payload, ack.to);
        }
      } catch (error) { console.error('ACK send failed:', error); }
    });

    const unsubDelivered = messageACKService.subscribe('messageDelivered', (event: any) => {
      if (!event?.messageId) return;
      setMessageDeliveryState(event.messageId, 'delivered', event.transportLayer || 'ack');
    });

    const unsubFailed = messageACKService.subscribe('messageFailed', (event: any) => {
      if (!event?.messageId) return;
      setMessageDeliveryState(event.messageId, 'failed', event.error || 'delivery_failed');
    });

    return () => { unsubSend(); unsubAck(); unsubDelivered(); unsubFailed(); };
  }, [nostrConnected, setMessageDeliveryState]);

  // Lifecycle mesh refresh
  useEffect(() => {
    const unsubState = mobileLifecycle.on('state_change', async (event: any) => {
      if (event?.data?.action === 'resume_mesh' || event?.data?.newState === 'active')
        await hybridMesh.refreshLocalMeshConnectivity();
    });
    const unsubNetwork = mobileLifecycle.on('network_change', async (event: any) => {
      if (event?.data?.state === 'online') await hybridMesh.refreshLocalMeshConnectivity();
    });
    return () => { unsubState(); unsubNetwork(); };
  }, []);

  // Security services
  useEffect(() => {
    const initializeSecurityServices = async () => {
      try {
        const unsubscribeTor = realTorService.subscribe('statusUpdated', () => {});
        const unsubscribeTorEnabled = realTorService.subscribe('enabled', () => {});
        const unsubscribeTorDisabled = realTorService.subscribe('disabled', () => {});
        const unsubscribePow = realPowService.subscribe('statsUpdated', () => {});
        const unsubscribePowEnabled = realPowService.subscribe('enabled', () => {});
        const unsubscribePowDisabled = realPowService.subscribe('disabled', () => {});
        const unsubscribeMarketplace = realMarketplaceService.subscribe('syncCompleted', () => {});
        return () => {
          unsubscribeTor(); unsubscribeTorEnabled(); unsubscribeTorDisabled();
          unsubscribePow(); unsubscribePowEnabled(); unsubscribePowDisabled();
          unsubscribeMarketplace();
        };
      } catch (error) {
        console.error('Failed to initialize security services:', error);
      }
    };
    initializeSecurityServices();
  }, []);

  // Nostr
  useEffect(() => {
    let cleanupFuncs: (() => void)[] = [];

    const initializeNostr = async () => {
      try {
        const success = nostrService.isConnected() ? true : await nostrService.initialize();
        if (success) {
          setNostrConnected(true);
          const hasOnboarded = localStorage.getItem('xitchat_onboarded');
          if (hasOnboarded) {
            try { await defaultRoomsService.initializeDefaultRooms(); } catch {}
          }

          // Nostr DMs (NIP-17 gift wraps) are opened and routed by hybridMesh,
          // which is the single entry point for private messages on every
          // transport — see the hybridMesh 'messageReceived' handler above.

          try {
            const unsubPeer = nostrService.subscribe('peerUpdated', (peer: NostrPeer) => {
              setNostrPeers(prev => [...prev.filter(p => p.id !== peer.id), peer]);
            });
            cleanupFuncs.push(unsubPeer);
          } catch {}

          try {
            const unsubProfile = nostrService.subscribe('profileLoaded', (profile) => {
              if (profile.name) setMyHandle(profile.name);
              if (profile.picture) setMyAvatar(profile.picture);
              if (profile.about) setMyMood(prev => ({ ...prev, text: profile.about }));
              if (profile.custom_fields?.emoji) setMyMood(prev => ({ ...prev, emoji: profile.custom_fields.emoji }));
            });
            cleanupFuncs.push(unsubProfile);
          } catch {}

          setNostrPeers(nostrService.getPeers());
        }
      } catch (error) {
        console.error('❌ Failed to initialize Nostr:', error);
        setNostrConnected(false);
      }
    };

    initializeNostr();
    return () => { cleanupFuncs.forEach(fn => fn()); };
  }, []);

  const [myMood, setMyMood] = useState({ text: 'Connected to the matrix.', emoji: '⚡' });
  const [myAvatar, setMyAvatar] = useState('/icon-192.png');
  const [myHandle, setMyHandle] = useState('symbolic');
  const [uptime, setUptime] = useState(0);
  const [myLocation, setMyLocation] = useState<{ lat: number, lng: number } | null>(null);
  const [isSOSActive, setIsSOSActive] = useState(false);
  const [showWallet, setShowWallet] = useState(false);
  const [showProfile, setShowProfile] = useState(false);

  // Presence Beacon
  useEffect(() => {
    const init = async () => {
      try {
        await presenceBeacon.initialize({ name: myHandle || 'Anonymous', handle: myHandle?.replace('@', '') || 'anon' });
        await presenceBeacon.start();
        presenceBeacon.joinRoom('global');
        presenceBeacon.joinRoom('local');
      } catch (error) {
        console.error('❌ Failed to initialize Presence Beacon:', error);
      }
    };
    init();
    return () => { presenceBeacon.stop(); };
  }, []);

  // Room membership by view
  useEffect(() => {
    if (!presenceBeacon.isConnected()) return;
    switch (view) {
      case 'rooms': presenceBeacon.joinRoom('rooms'); break;
      case 'chats': presenceBeacon.joinRoom('chats'); break;
      case 'map': presenceBeacon.joinRoom('radar'); break;
      case 'buzz': presenceBeacon.joinRoom('buzz'); break;
      case 'games': presenceBeacon.joinRoom('games'); break;
      case 'tradepost':
      case 'joebanker': presenceBeacon.joinRoom('marketplace'); break;
      default:
        ['rooms', 'chats', 'radar', 'buzz', 'games', 'marketplace'].forEach(room => {
          if (view !== room && view !== 'chats' && view !== 'map') presenceBeacon.leaveRoom(room);
        });
    }
  }, [view]);

  // Geolocation
  useEffect(() => {
    setMyLocation({ lat: -26.2041, lng: 28.0473 });
    let watchId: number | undefined;
    try {
      if ('geolocation' in navigator && navigator.geolocation) {
        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            if (pos?.coords?.latitude !== undefined && pos?.coords?.longitude !== undefined) {
              setMyLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
            }
          },
          (err) => { console.log('Location unavailable:', err?.message); },
          { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
        );
      }
    } catch (error) {
      console.log('Geolocation not available:', error);
    }
    return () => {
      try {
        if (watchId !== undefined) navigator.geolocation?.clearWatch(watchId);
      } catch {}
    };
  }, []);

  // Geohash channel messages
  useEffect(() => {
    const unsubscribe = geohashChannels.subscribe('messageReceived', (message: any) => {
      if (!message?.id || !message?.channelId) return;
      
      console.log(`[ROOM] Received message from channel: ${message.channelId}, content: ${message.content?.substring(0, 30)}...`);
      
      setChats(prev => {
        return prev.map(chat => {
          if (chat.type !== 'room') return chat;
          
          // Enhanced channel matching logic for room messages
          let isMatchingRoom = false;
          let nextParticipantId = chat.participant.id;
          
          // 1. Direct channel ID match
          if (chat.participant.id === message.channelId) {
            isMatchingRoom = true;
          }
          // 2. Channel name match (for rooms that might have different IDs but same name)
          else {
            const channels = geohashChannels.getNearbyChannels();
            const messageChannel = channels.find(c => c.id === message.channelId);
            if (messageChannel && 
                (messageChannel.name.toLowerCase().includes(chat.participant.name.toLowerCase()) ||
                 chat.participant.name.toLowerCase().includes(messageChannel.name.toLowerCase()))) {
              isMatchingRoom = true;
              // Keep chat state immutable while aligning room chat to the canonical channel ID
              nextParticipantId = message.channelId;
            }
          }
          
          if (!isMatchingRoom) return chat;
          
          const newMsg: Message = {
            id: message.id,
            senderId: message.nodeId || 'unknown',
            senderHandle: message.nodeHandle || `@${String(message.nodeId || 'peer').slice(0, 8)}`,
            text: message.content || '',
            timestamp: message.timestamp || Date.now()
          };
          
          if (isSystemMessage(newMsg.text)) return chat;

          const isActiveRoom = activeChatIdRef.current === chat.id || (activeChatIdRef.current && chatsRef.current.find((c: Chat) => c.id === activeChatIdRef.current)?.participant?.id === chat.participant?.id);
          if (!isActiveRoom) {
            window.dispatchEvent(new CustomEvent('newTransmission', {
              detail: {
                message: `${newMsg.senderHandle || chat.participant.name}: ${newMsg.text.substring(0, 60)}`,
                type: 'chat'
              }
            }));
          }

          return {
            ...chat,
            participant: nextParticipantId !== chat.participant.id
              ? { ...chat.participant, id: nextParticipantId }
              : chat.participant,
            // Room messages are displayed directly from geohashChannels in ChatWindow — don't
            // duplicate them into chat.messages (causes localStorage bloat and stale reads).
            lastMessage: message.content || '',
            unreadCount: isActiveRoom ? chat.unreadCount : (chat.unreadCount || 0) + 1
          };
        });
      });
    });
    return () => unsubscribe();
  }, []);

  // Custom transmission toasts
  useEffect(() => {
    const handleCustomTransmission = (event: CustomEvent) => {
      const newTransmission = {
        id: `custom-transmission-${Date.now()}`,
        message: event.detail.message,
        type: event.detail.type || 'system',
        timestamp: Date.now()
      };
      setTransmissions(prev => [...prev, newTransmission]);
      setTimeout(() => setTransmissions(prev => prev.filter(t => t.id !== newTransmission.id)), 6000);
    };

    const handleAppUpdate = (event: CustomEvent) => {
      const updateInfo = event.detail;
      const newTransmission = {
        id: `update-${Date.now()}`,
        message: `New update available: v${updateInfo.version} - ${updateInfo.releaseNotes}`,
        type: 'update' as const,
        timestamp: Date.now()
      };
      setTransmissions(prev => [...prev, newTransmission]);
      setTimeout(() => setTransmissions(prev => prev.filter(t => t.id !== newTransmission.id)), 10000);
    };

    window.addEventListener('newTransmission', handleCustomTransmission as EventListener);
    window.addEventListener('appUpdateAvailable', handleAppUpdate as EventListener);
    return () => {
      window.removeEventListener('newTransmission', handleCustomTransmission as EventListener);
      window.removeEventListener('appUpdateAvailable', handleAppUpdate as EventListener);
    };
  }, []);

  const handleRemoveTransmission = (id: string) => {
    setTransmissions(prev => prev.filter(t => t.id !== id));
  };

  useEffect(() => { startBootSequence(); }, []);

  const startBootSequence = () => {
    setBootLogs([]);
    setIsBooting(true);
    const logs = [
      "XITCHAT_BOOT_LOADER System V",
      "CORE: initializing_kernel...",
      "MESH: establishing_peer_connections...",
      "AUTH: validating_node_identity...",
      "GPS: locking_geohash_sector_428F...",
      "SIGNAL: decrypting_incoming_packets...",
      "UPDATE: checking_for_new_versions...",
      "GEMMA: checking_on_device_ai...",
      "SUCCESS: xitchat_online."
    ];
    let i = 0;
    const interval = setInterval(() => {
      if (i < logs.length) {
        setBootLogs(prev => [...prev, `[${new Date().toLocaleTimeString()}] ${logs[i]}`]);
        i++;
      } else {
        clearInterval(interval);
        setTimeout(async () => {
          setIsBooting(false);

          // On native (Android/iOS): check if Gemma model is present
          // Only show the setup screen if a real model URL is configured —
          // skip silently when GEMMA_MODEL_URL is still the placeholder so
          // Play Store users reach onboarding immediately.
          const gemmaUrlIsReal = GEMMA_MODEL_URL.length > 0;
          if (Capacitor.isNativePlatform()) {
            if (isGemmaSetupDone()) {
              // Model was previously downloaded — load it silently in the background
              const status = await getGemmaLocalStatus();
              if (status?.modelExists) {
                initializeGemmaLocal().catch(() => {/* non-fatal */});
              }
            } else if (gemmaUrlIsReal) {
              // First install and a real model URL is configured — show the one-time download screen
              setShowGemmaSetup(true);
              return; // checkOnboardingStatus called after setup completes
            }
            // else: URL is still placeholder — skip Gemma setup, proceed to app
          }

          checkOnboardingStatus();
          appUpdateService.startPeriodicChecks();
        }, 800);
      }
    }, 120);
  };

  const handleGemmaSetupComplete = () => {
    setShowGemmaSetup(false);
    checkOnboardingStatus();
    appUpdateService.startPeriodicChecks();
  };

  const checkOnboardingStatus = () => {
    const onboarded = localStorage.getItem('xitchat_onboarded');
    let savedHandle = localStorage.getItem('xitchat_handle');
    const needsNamePrompt = !savedHandle || savedHandle === 'symbolic';
    // Every user used to start as "@symbolic", so everyone on the radar and in
    // rooms looked identical. Give each a distinct default from their key.
    if (needsNamePrompt) {
      const pk = localStorage.getItem('xitchat_pubkey') || '';
      const suffix = /^[0-9a-f]{64}$/i.test(pk) ? pk.slice(0, 6) : Math.random().toString(36).slice(2, 8);
      savedHandle = `user${suffix}`;
      localStorage.setItem('xitchat_handle', savedHandle);
    }
    const savedAvatar = localStorage.getItem('xitchat_avatar');
    const savedMood = localStorage.getItem('xitchat_mood');
    const savedUplinkCore = localStorage.getItem('xitchat_uplink_core');

    if (savedHandle) {
      setMyHandle(savedHandle);
      geohashChannels.setMyHandle(savedHandle);
      presenceBeacon.updateIdentity({ handle: savedHandle, name: savedHandle });
    }
    if (savedAvatar) setMyAvatar(savedAvatar);
    if (savedMood) setMyMood(JSON.parse(savedMood));
    if (savedUplinkCore) window.dispatchEvent(new CustomEvent('setUplinkCore', { detail: savedUplinkCore }));

    if (!onboarded) {
      setShowOnboarding(true);
    } else if (needsNamePrompt) {
      setView('profile');
    } else {
      setView('chats');
    }
  };

  const handleOnboardingComplete = async () => {
    localStorage.setItem('xitchat_onboarded', 'true');
    setShowOnboarding(false);
    
    // Start native transports now that the user has granted permissions.
    // hybridMesh.initialize() already ran on mount (Nostr/WebRTC/Broadcast).
    // This call adds Bluetooth + WiFi Direct without re-subscribing everything.
    // Native transports (Bluetooth/WiFi Direct) are started as part of hybridMesh.initialize()
    
    // Permissions were granted during onboarding — start the background mesh service
    // (no-op on web; respects the "Keep mesh running in background" toggle).
    meshService.startIfEnabled().catch(() => {});

    try {
      await defaultRoomsService.initializeDefaultRooms();
    } catch (error) {
      console.error('Failed to auto-join default rooms:', error);
    }
    setView('profile');
  };

  const handleWipeNode = () => {
    if (confirm('DANGER: This will permanently wipe your node identity and ALL mesh history. This cannot be undone. Proceed?')) {
      // Remove all known XitChat keys
      const knownKeys = [
        'xitchat_onboarded', 'xitchat_handle', 'xitchat_name', 'xitchat_pubkey',
        'xitchat_avatar', 'xitchat_mood', 'xitchat_uplink_core', 'xitchat_auth_pin',
        'xitchat_privacy_settings', 'xitchat_default_rooms_joined', 'xitchat_gallery_images', 'xitchat_gallery_v2', 'xitchat_gallery_likes_v1', 'xitchat_trade_v2',
        'xitchat_intelligence_feed', 'xitchat_message_ack', 'xitchat_muted_buzz_nodes',
        'xitchat_geohash_discovery', 'nostr_pubkey', 'identity_secp256k1_sk_hex_v1',
        'mesh_data_store', 'mesh_node_statuses', 'mesh_permissions', 'mesh_transactions',
        'mesh_wallet', 'nostr_key', 'pow_settings', 'tor_settings',
        'xc_economy', 'joebanker_data', 'nodeshop_purchases', 'marketplace_listings',
        'geohash_channels', 'geohash_messages', 'snake_high_score',
      ];
      knownKeys.forEach(k => localStorage.removeItem(k));

      // Remove dynamic/prefixed keys (mesh signaling, chat history, room settings)
      const prefixes = ['xitchat-', 'mesh-', 'chat_settings_', 'xc_room_'];
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && prefixes.some(p => key.startsWith(p))) {
          localStorage.removeItem(key);
        }
      }

      // Remove any remaining namespaced keys containing xitchat/nostr/mesh
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && (key.includes('xitchat') || key.includes('nostr') || key.includes('mesh'))) {
          localStorage.removeItem(key);
        }
      }

      window.location.reload();
    }
  };

  const handleHandleChange = (val: string) => {
    const clean = val.replace(/[^a-z0-9_]/gi, '').toLowerCase();
    setMyHandle(clean);
    localStorage.setItem('xitchat_handle', clean);
    geohashChannels.setMyHandle(clean);
    presenceBeacon.updateIdentity({ handle: clean, name: clean });
  };

  const handleAvatarChange = (val: string) => {
    setMyAvatar(val);
    localStorage.setItem('xitchat_avatar', val);
    broadcastProfileChange('avatar', val);
  };

  const handleMoodChange = (val: { text: string; emoji: string }) => {
    setMyMood(val);
    localStorage.setItem('xitchat_mood', JSON.stringify(val));
    broadcastProfileChange('mood', val);
  };

  const handleUplinkCoreChange = (val: string) => {
    localStorage.setItem('xitchat_uplink_core', val);
    broadcastProfileChange('uplinkCore', val);
  };

  const broadcastProfileChange = (_type: string, _value: any) => {
    // Profile updates propagate via mesh presence beacons — injecting local chat messages caused
    // every avatar/mood save to spam "[PROFILE_UPDATE]" as a visible message in every conversation.
  };

  useEffect(() => { document.body.className = `theme-${isSOSActive ? 'red' : theme} crt`; }, [theme, isSOSActive]);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const activeChat = chats.find(c => c.id === activeChatId) || null;
  const chatsRef = useRef(chats);
  useEffect(() => { chatsRef.current = chats; }, [chats]);
  const normalizePeerToken = (value?: string) => (value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const handleOpenChat = (user: User) => {
    setSelectedUser(null);
    // Chats are keyed by the verified identity (pubkey) only. A matching handle
    // never merges or re-binds a chat: handles are self-chosen display names.
    const existing = chats.find(c => c.participant.id === user.id);
    // Opening a conversation yourself means you want to hear back from them.
    if (/^[0-9a-f]{64}$/i.test(user.id)) contactPolicy.accept(user.id);

    if (existing) {
      setActiveChatId(existing.id);
      setChats(prev => prev.map(c => c.id === existing.id ? { ...c, unreadCount: 0, isRequest: false } : c));
    } else {
      const newChat: Chat = {
        id: `chat-${Date.now()}`,
        type: 'private',
        participant: user,
        lastMessage: '',
        unreadCount: 0,
        messages: []
      };
      setChats(p => [newChat, ...p]);
      setActiveChatId(newChat.id);
    }
    setView('chats');
  };

  // ── /msg: open the chat, then send once it is the active chat ─────────────
  const pendingCommandSendRef = useRef<{ participantId: string; text: string } | null>(null);

  // ── Message requests: accept / block / report ─────────────────────────────
  const handleAcceptRequest = useCallback((chatId: string) => {
    setChats(prev => prev.map(c => {
      if (c.id !== chatId) return c;
      contactPolicy.accept(c.participant.id);
      return { ...c, isRequest: false };
    }));
  }, []);

  const removeChatAndBlock = useCallback((chatId: string, notice: string) => {
    setChats(prev => {
      const target = prev.find(c => c.id === chatId);
      if (target) contactPolicy.block(target.participant.id);
      const next = prev.filter(c => c.id !== chatId);
      persistChats(next);
      return next;
    });
    if (activeChatIdRef.current === chatId) setActiveChatId(null);
    window.dispatchEvent(new CustomEvent('newTransmission', { detail: { message: notice, type: 'system' } }));
  }, []);

  const handleBlockSender = useCallback((chatId: string) => {
    removeChatAndBlock(chatId, 'BLOCKED: you will not receive messages from this sender.');
  }, [removeChatAndBlock]);

  const handleReportSender = useCallback((chatId: string) => {
    const target = chats.find(c => c.id === chatId);
    if (target) {
      const report = {
        pubkey: target.participant.id,
        handle: target.participant.handle,
        reason: target.isRequest ? 'Unsolicited message request (possible scam/phishing)' : 'Reported by user',
        reportedAt: Date.now(),
        messages: target.messages
          .filter(m => m.senderId !== 'me')
          .map(m => ({ id: m.id, text: m.text || '', timestamp: m.timestamp }))
      };
      contactPolicy.saveReport(report);
      // Hand the report to the user's mail app; nothing is sent automatically.
      try { window.open(contactPolicy.reportMailto(report), '_blank'); } catch { /* no mail handler */ }
    }
    removeChatAndBlock(chatId, `REPORTED: sender blocked. Report saved; send it to ${SAFETY_EMAIL} if your mail app did not open.`);
  }, [chats, removeChatAndBlock]);

  const handleChatSelect = useCallback((chatId: string | null) => {
    setActiveChatId(chatId);
    if (!chatId) return;
    setChats(prev => prev.map(c =>
      c.id === chatId && (c.unreadCount || 0) > 0 ? { ...c, unreadCount: 0 } : c
    ));
  }, []);

  useEffect(() => {
    if (!activeChatId) return;
    setChats(prev => prev.map(c =>
      c.id === activeChatId && (c.unreadCount || 0) > 0 ? { ...c, unreadCount: 0 } : c
    ));
  }, [activeChatId]);

  const handleSendMessage = useCallback(async (text: string, options?: { imageUrl?: string; videoUrl?: string; replyTo?: Message['replyTo'], nostrRecipient?: string, encryptedData?: any }) => {
    if (!activeChatId) return;
    // Always read from chatsRef so we never have a stale closure over chats
    const currentChat = chatsRef.current.find(c => c.id === activeChatId) || null;
    const isXitBotHandle = normalizePeerToken(currentChat?.participant?.handle) === 'xitbot';
    const isLocalXitBotChat =
      (currentChat?.participant.id === 'xit-bot' || isXitBotHandle) &&
      !options?.imageUrl && !options?.videoUrl;

    const newMessage: Message = {
      id: Math.random().toString(36).substr(2, 9),
      senderId: 'me',
      senderHandle: myHandle,
      text,
      deliveryStatus: 'sending',
      imageUrl: options?.imageUrl,
      videoUrl: options?.videoUrl,
      replyTo: options?.replyTo,
      timestamp: Date.now(),
      encryptedData: options?.encryptedData
    };

    const lastMsgPreview = options?.imageUrl ? '[IMAGE TRANSMISSION]' : options?.videoUrl ? '[VIDEO TRANSMISSION]' : text;
    setChats(prev => prev.map(c => c.id === activeChatId ? { ...c, lastMessage: lastMsgPreview, messages: [...c.messages, newMessage] } : c));

    if (isLocalXitBotChat) {
      setMessageDeliveryState(newMessage.id, 'delivered', 'ai_local');
    } else {
      // Route to geohashChannels for any room chat (type='room' OR participant.id starts with 'room-')
      const isRoomChat = currentChat?.type === 'room' || currentChat?.participant?.id?.startsWith('room-');
      if (isRoomChat && !options?.imageUrl && !options?.videoUrl) {
        try {
          let channelId = currentChat!.participant.id;
          // If channel ID isn't a known room format, try to find/create the right one
          if (!channelId.includes('xitchat-local-') && !channelId.startsWith('room-')) {
            const channels = geohashChannels.getNearbyChannels();
            const matchingChannel = channels.find(c =>
              c.name.toLowerCase().includes(currentChat!.participant.name.toLowerCase()) ||
              c.id.toLowerCase().includes(currentChat!.participant.name.toLowerCase())
            );
            if (matchingChannel) {
              channelId = matchingChannel.id;
            } else {
              channelId = await geohashChannels.createChannel(
                currentChat!.participant.name,
                `Room for ${currentChat!.participant.name}`,
                true, false, false
              );
              setChats(prev => prev.map(c =>
                c.id === activeChatId ? { ...c, participant: { ...c.participant, id: channelId } } : c
              ));
            }
          }
          console.log(`[ROOM] Sending to channel: ${channelId} text: ${text.substring(0, 50)}`);
          await geohashChannels.sendMessage(channelId, text, 'text');
          setMessageDeliveryState(newMessage.id, 'delivered', 'room');
        } catch (error) {
          console.error('Failed to send room message:', error);
          setMessageDeliveryState(newMessage.id, 'failed', 'room_send_failed');
        }
      } else {
        try {
          // Route strictly by the contact's verified pubkey (never by handle).
          const meshTargetId =
            hybridMesh.resolvePubkey(currentChat?.participant?.id) ||
            hybridMesh.resolvePubkey(options?.nostrRecipient) ||
            undefined;
          if (!meshTargetId) {
            setMessageDeliveryState(newMessage.id, 'failed', 'unverified_peer');
            window.dispatchEvent(new CustomEvent('newTransmission', {
              detail: { message: 'Cannot send privately yet: this contact has not identified itself. Ask them to open XitChat nearby or share their QR invite.', type: 'system' }
            }));
            return;
          }

          if (meshTargetId) messageACKService.trackOutgoingMessage(newMessage.id, meshTargetId, text, 'relay', true);

          const sent = await hybridMesh.sendMessage(text, meshTargetId, undefined, newMessage.id, {
            imageUrl: options?.imageUrl,
            videoUrl: options?.videoUrl,
            replyTo: options?.replyTo
          });
          setMessageDeliveryState(newMessage.id, sent ? 'delivered' : 'failed', sent ? 'mesh' : 'no_route');
          if (sent) messageACKService.markMessageDelivered(newMessage.id, meshTargetId, 'relay');
        } catch (error) {
          console.error('❌ Failed to send via hybrid mesh:', error);
          setMessageDeliveryState(newMessage.id, 'failed', 'exception');
        }
      }

      // Private messages are NOT synced through meshDataSync (that broadcast them to every peer).
    }

    if (isLocalXitBotChat) {
      const targetChatId = activeChatId;
      if (!targetChatId) return;

      const requestId = ++botRequestCounterRef.current;
      const botMessageId = `bot-stream-${requestId}`;
      const startedAt = Date.now();
      const providerStatus = hybridAI.getProviderStatus();
      const streamProvider = providerStatus.groqHealthy ? 'groq' : providerStatus.primary === 'gemini' ? 'gemini' : 'mesh';

      const placeholderMessage: Message = { id: botMessageId, senderId: 'xit-bot', text: '', timestamp: startedAt, isAi: true };
      setBotStreamState({ active: true, provider: streamProvider });
      setChats(prev => prev.map(c =>
        c.id === targetChatId
          ? { ...c, lastMessage: 'XitBot is typing...', messages: [...c.messages, placeholderMessage] }
          : c
      ));

      try {
        let latestText = '';
        const finalText = await streamXitBotResponse(text, (_token, fullText) => {
          latestText = fullText;
          setChats(prev => prev.map(c => {
            if (c.id !== targetChatId) return c;
            return {
              ...c,
              lastMessage: fullText || 'XitBot is typing...',
              messages: c.messages.map(m => m.id === botMessageId ? { ...m, text: fullText } : m)
            };
          }));
        });

        const resolvedText = finalText || latestText || 'Sorry, I hit static in the mesh. Please try again.';
        setChats(prev => prev.map(c => {
          if (c.id !== targetChatId) return c;
          return {
            ...c,
            lastMessage: resolvedText,
            messages: c.messages.map(m => m.id === botMessageId ? { ...m, text: resolvedText, timestamp: Date.now() } : m)
          };
        }));
      } catch (error) {
        setChats(prev => prev.map(c => {
          if (c.id !== targetChatId) return c;
          const fallback = 'Signal dropped while generating response. Please retry.';
          return { ...c, lastMessage: fallback, messages: c.messages.map(m => m.id === botMessageId ? { ...m, text: fallback, timestamp: Date.now() } : m) };
        }));
      } finally {
        setBotStreamState({ active: false, provider: streamProvider });
      }
    }
  }, [activeChatId, myHandle, nostrConnected, nostrPeers, setMessageDeliveryState]);

  // Deliver a /msg body once its chat is active (declared after handleSendMessage).
  useEffect(() => {
    const pending = pendingCommandSendRef.current;
    if (!pending || !activeChatId) return;
    const active = chats.find(c => c.id === activeChatId);
    if (active?.participant.id !== pending.participantId) return;
    pendingCommandSendRef.current = null;
    void handleSendMessage(pending.text);
  }, [activeChatId, chats, handleSendMessage]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    if (!activeChatId) return;
    
    const currentChat = chats.find(c => c.id === activeChatId);
    
    // Check if this is a room chat - if so, use geohashChannels delete
    if (currentChat?.type === 'room') {
      try {
        const success = await geohashChannels.deleteChannelMessage(currentChat.participant.id, messageId);
        if (success) {
          // Update local state for room chat
          setChats(prev => {
            const updatedChats = prev.map(chat => {
              if (chat.id !== activeChatId) return chat;
              const updatedMessages = chat.messages.filter(msg => msg.id !== messageId);
              return { ...chat, messages: updatedMessages, lastMessage: updatedMessages.at(-1)?.text || 'No messages' };
            });
            
            // Persist the updated chats to storage
            persistChats(updatedChats);
            
            return updatedChats;
          });
        }
      } catch (error) {
        console.error('Failed to delete room message:', error);
      }
      return;
    }
    
    // For private chats, use the original mesh sync logic
    setChats(prev => {
      const updatedChats = prev.map(chat => {
        if (chat.id !== activeChatId) return chat;
        const updatedMessages = chat.messages.filter(msg => msg.id !== messageId);
        return { ...chat, messages: updatedMessages, lastMessage: updatedMessages.at(-1)?.text || 'No messages' };
      });
      
      // Persist the updated chats to storage
      persistChats(updatedChats);
      
      return updatedChats;
    });

    // Deletion is local only. It used to be broadcast to every peer with the
    // chat id attached (linkable metadata), and no peer ever applied it.
  }, [activeChatId, chats]);

  const handleForwardMessage = useCallback((message: Message, targetChatId: string) => {
    const fwdMessage: Message = {
      ...message,
      id: Math.random().toString(36).substr(2, 9),
      text: `[FWD] ${message.text}`,
      timestamp: Date.now(),
      senderId: 'me',
      senderHandle: myHandle
    };
    setChats(prev => prev.map(c =>
      c.id === targetChatId
        ? { ...c, lastMessage: `[FWD] ${message.text}`, messages: [...c.messages, fwdMessage] }
        : c
    ));
    setActiveChatId(targetChatId);
    setView('chats');
  }, [myHandle]);

  const handleReaction = useCallback((chatId: string, messageId: string, emoji: string) => {
    setChats(prev => prev.map(c => {
      if (c.id !== chatId) return c;
      return {
        ...c,
        messages: c.messages.map(m => {
          if (m.id !== messageId) return m;
          const reactions = m.reactions || [];
          const existingReaction = reactions.find(r => r.emoji === emoji);
          let newReactions;
          if (existingReaction) {
            if (existingReaction.users.includes('me')) {
              newReactions = reactions.map(r =>
                r.emoji === emoji ? { ...r, count: r.count - 1, users: r.users.filter(u => u !== 'me') } : r
              ).filter(r => r.count > 0);
            } else {
              newReactions = reactions.map(r =>
                r.emoji === emoji ? { ...r, count: r.count + 1, users: [...r.users, 'me'] } : r
              );
            }
          } else {
            newReactions = [...reactions, { emoji, count: 1, users: ['me'] }];
          }
          return { ...m, reactions: newReactions };
        })
      };
    }));
  }, []);

  const handleClearChatHistory = useCallback((chatId: string) => {
    setChats(prev => prev.map(c =>
      c.id === chatId ? { ...c, messages: [], lastMessage: '', unreadCount: 0 } : c
    ));
  }, []);

  const triggerSOS = () => setIsSOSActive(true);

  const handleBuyItem = (name: string, price: number, itemTheme?: string) => {
    if (xcEconomy.spendXC(price, `Purchased: ${name}`, 'nodeshop')) {
      setBalance(xcEconomy.getBalance());
      if (itemTheme) setTheme(itemTheme as any);
      alert(`PURCHASE_COMPLETE: ${name} added to your inventory!`);
    } else {
      alert(`NOT ENOUGH XC: earn points with daily logins, posts and games. ${XC_DISCLAIMER}`);
    }
  };

  // Trade board "contact seller": a private chat keyed by the seller's
  // verified identity key (never by handle). Nothing is sent automatically.
  const handleMarketplaceContact = (pubkey: string, label: string) => {
    if (!/^[0-9a-f]{64}$/i.test(pubkey)) return;
    const user: User = {
      id: pubkey.toLowerCase(),
      name: label.replace(/^@/, '') || `Peer ${pubkey.slice(0, 8)}`,
      handle: label.startsWith('@') ? label : `@${pubkey.slice(0, 8)}`,
      avatar: '/icon-192.png', status: 'Online', mood: 'Local Trade'
    };
    handleOpenChat(user);
  };

  const handleNostrPeerChat = (peer: NostrPeer) => {
    // Chats are keyed by the raw pubkey (never `nostr-<id>`), so messages from
    // this person land in the same chat and sending routes by verified key.
    const pk = String(peer.publicKey || peer.id || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pk)) return;
    const user: User = {
      id: pk,
      name: peer.name || 'Nostr User',
      handle: displayHandle(pk, peer.name),
      avatar: '/icon-192.png', // remote profile pictures are not loaded into chats
      status: 'Online',
      mood: peer.about || 'Connected via Nostr'
    };
    handleOpenChat(user);
  };

  const handleSearchNostrUsers = async (query: string) => {
    if (!nostrConnected) return;
    try {
      const results = await nostrService.searchUsers(query);
      setNostrPeers(results);
    } catch (error) {
      console.error('❌ Failed to search Nostr users:', error);
    }
  };

  const renderServiceView = () => {
    switch (view) {
      case 'apps':
        const services = [
          { id: 'buzz', icon: 'fa-rss', label: 'The Buzz', color: 'text-amber-400', desc: 'Public posts from people on XitChat. Anyone can read them.' },
          { id: 'marketplace', icon: 'fa-users-viewfinder', label: 'Local Trade', color: 'text-green-400', desc: 'Community board for real items & meetups.' },
          { id: 'xc_dashboard', icon: 'fa-coins', label: 'XC Points', color: 'text-yellow-400', desc: 'Your XC game points, streak and achievements. No cash value.' },
          { id: 'tradepost', icon: 'fa-shop', label: 'Node Shop', color: 'text-cyan-400', desc: 'Spend XC points on themes and skins.' },
          { id: 'games', icon: 'fa-gamepad', label: 'Play Lounge', color: 'text-purple-400', desc: 'Retro arcade and gaming.' },
          { id: 'gallery', icon: 'fa-images', label: 'Pics Gallery', color: 'text-orange-400', desc: 'Shared node transmissions.' },
          { id: 'nostr', icon: 'fa-globe', label: 'Nostr Network', color: 'text-violet-400', desc: 'Discover global peers on the Nostr network.' },
        ];
        return (
          <div className="flex-1 p-6 overflow-y-auto bg-black text-current animate-in fade-in zoom-in-95 duration-300">
            <div className="flex justify-between items-center mb-10 border-b border-current pb-4">
              <div>
                <h2 className="text-3xl font-bold uppercase tracking-tighter glow-text">hub_launch.bin</h2>
                <p className="text-[10px] font-bold opacity-50 uppercase tracking-[0.2em] mt-1 text-white/40">all_active_services</p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 max-w-5xl mx-auto">
              {services.map(s => (
                <button key={s.id} onClick={() => setView(s.id as View)}
                  className="p-6 border border-current border-opacity-20 bg-[#050505] flex flex-col items-start text-left gap-4 hover:bg-white/[0.05] hover:border-opacity-100 transition-all group active:scale-95">
                  <div className={`text-3xl ${s.color} group-hover:scale-110 transition-transform`}>
                    <i className={`fa-solid ${s.icon}`}></i>
                  </div>
                  <div>
                    <h3 className="text-lg font-bold uppercase tracking-tight text-white group-hover:text-white">{s.label}</h3>
                    <p className="text-[10px] opacity-40 uppercase tracking-widest mt-1 text-white/50 group-hover:opacity-80">{s.desc}</p>
                  </div>
                  <div className="mt-2 text-[8px] font-bold uppercase tracking-[0.3em] opacity-20 group-hover:opacity-100 flex items-center gap-2">
                    launch_subroutine <i className="fa-solid fa-arrow-right"></i>
                  </div>
                </button>
              ))}
            </div>
          </div>
        );
      case 'buzz': return <BuzzView onBack={() => setView('apps')} />;
      case 'marketplace': return <MarketplaceView onBack={() => setView('apps')} onContact={handleMarketplaceContact} />;
      case 'rooms': return <RoomsView onJoinRoom={(roomId) => { handleJoinRoom(roomId); setView('chats'); }} />;
      case 'games': return <GamesView onWinXC={(amount) => { xcEconomy.addXC(amount, 'Game winnings', 'games'); setBalance(xcEconomy.getBalance()); }} onBack={() => setView('apps')} />;
      case 'tradepost': return <NodeShopView balance={balance} onBuyItem={handleBuyItem} currentTheme={theme} onBack={() => setView('apps')} />;
      case 'joebanker': // JoeBanker was merged into XC Points
        return <XCDashboard balance={balance} onBack={() => setView('apps')} />;
      case 'xc_dashboard': return <XCDashboard balance={balance} onBack={() => setView('apps')} />;
      case 'gallery': return <GalleryView onBack={() => setView('apps')} />;
      case 'native': return <NativeFeaturesView onBack={() => setView('apps')} />;
      case 'nostr':
        return (
          <div className="flex-1 p-3 overflow-y-auto bg-black text-current animate-in fade-in zoom-in-95 duration-300">
            <div className="flex justify-between items-center mb-4 border-b border-current pb-3">
              <div className="flex items-center gap-2 min-w-0">
                <button onClick={() => setView('apps')} className="terminal-btn px-2 py-0 h-8 text-[10px] uppercase shrink-0">back</button>
                <div className="min-w-0">
                  <h2 className="text-xl font-bold uppercase tracking-tight glow-text truncate">nostr_network.bin</h2>
                  <p className="text-[9px] font-bold opacity-50 uppercase tracking-wider mt-0.5 text-white/40 truncate">
                    {nostrConnected ? 'connected_to_global_mesh' : 'offline_mode'}
                  </p>
                </div>
              </div>
              <div className={`ml-2 shrink-0 px-2 py-1 text-xs font-bold uppercase ${nostrConnected ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'} border border-current border-opacity-20`}>
                {nostrConnected ? 'ONLINE' : 'OFFLINE'}
              </div>
            </div>
            <div className="mb-4 p-3 border border-current border-opacity-20 bg-[#050505]">
              <div className="flex items-center gap-3 mb-3">
                <div className={`w-3 h-3 rounded-full shrink-0 ${nostrConnected ? 'bg-green-400 animate-pulse' : 'bg-red-400'}`}></div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold uppercase">Network Status</h3>
                  <p className="text-xs opacity-60 truncate">
                    {nostrConnected ? `Connected to ${(nostrService.getConnectionInfo() as any).relayCount} relays` : 'Disconnected from Nostr network'}
                  </p>
                </div>
              </div>
              {nostrConnected && (
                <div className="text-xs font-mono opacity-40 truncate">
                  Public Key: <span className="text-[#00ff41]">{nostrService.getPublicKey()?.substring(0, 16)}...</span>
                </div>
              )}
            </div>
            <div className="mb-4">
              <h3 className="text-sm font-bold uppercase mb-3">search_nodes</h3>
              <div className="flex gap-2">
                <input type="text" placeholder="Search Nostr users..."
                  className="flex-1 min-w-0 bg-black border border-current border-opacity-20 px-3 py-2 text-sm font-mono focus:outline-none focus:border-opacity-100"
                  onKeyPress={(e) => {
                    if (e.key === 'Enter' && e.currentTarget.value) {
                      handleSearchNostrUsers(e.currentTarget.value);
                      e.currentTarget.value = '';
                    }
                  }} />
                <button onClick={() => {
                  const input = document.querySelector('input[placeholder="Search Nostr users..."]') as HTMLInputElement;
                  if (input?.value) { handleSearchNostrUsers(input.value); input.value = ''; }
                }} className="shrink-0 px-3 py-2 border border-current border-opacity-20 text-xs font-bold uppercase hover:bg-white/[0.05] active:scale-95 transition-all">
                  Search
                </button>
              </div>
            </div>
            <div>
              <div className="flex justify-between items-center mb-3">
                <h3 className="text-sm font-bold uppercase truncate min-w-0">active_nodes ({nostrPeers.length})</h3>
                <button onClick={() => setShowQRDiscovery(!showQRDiscovery)}
                  className="shrink-0 ml-2 px-2 py-1 text-xs bg-green-600 text-white rounded hover:bg-green-700 transition-colors">
                  🔍 Discover
                </button>
              </div>
              <div className="space-y-2">
                {nostrPeers.length === 0 ? (
                  <p className="text-xs opacity-40 text-center py-8">No Nostr peers found. Search for users above.</p>
                ) : (
                  nostrPeers.map(peer => (
                    <div key={peer.id} onClick={() => handleNostrPeerChat(peer)}
                      className="p-3 border border-current border-opacity-20 bg-[#050505] hover:bg-white/[0.05] cursor-pointer transition-all group">
                      <div className="flex items-center gap-3">
                        <img src={peer.picture || '/icon-192.png'} alt={peer.name || 'Nostr User'} className="w-10 h-10 shrink-0 rounded-full object-cover" />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <h4 className="font-bold text-sm group-hover:text-[#00ff41] truncate">
                              {peer.name || `Anonymous ${peer.id.substring(0, 8)}`}
                            </h4>
                            {peer.nip05 && <span className="text-xs opacity-40 font-mono truncate">{peer.nip05}</span>}
                          </div>
                          <p className="text-xs opacity-60 mt-0.5 truncate">{peer.about || 'No description available'}</p>
                          <p className="text-xs opacity-40 font-mono mt-0.5">{peer.id.substring(0, 16)}...</p>
                        </div>
                        <div className="text-xs opacity-40 shrink-0"><i className="fa-solid fa-message"></i></div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            {showQRDiscovery && (
              <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4">
                <div className="bg-black border border-green-500/30 rounded-lg max-w-lg w-full max-h-[90vh] overflow-y-auto">
                  <div className="flex justify-between items-center p-3 border-b border-green-500/30">
                    <h3 className="text-base font-bold text-green-400">🔗 Peer Discovery</h3>
                    <button onClick={() => setShowQRDiscovery(false)} className="text-gray-400 hover:text-white">✕</button>
                  </div>
                  <div className="p-3">
                    <QRDiscovery onPeerConnected={(peer) => { console.log('Peer connected via QR:', peer); setShowQRDiscovery(false); }} />
                  </div>
                </div>
              </div>
            )}
            {discoveredPeers.length > 0 && (
              <div className="mt-4">
                <h3 className="text-sm font-bold uppercase mb-3">discovered_peers ({discoveredPeers.length})</h3>
                <div className="space-y-2">
                  {discoveredPeers.map(peer => (
                    <div key={peer.id} onClick={() => enhancedDiscovery.connectToPeer(peer.id)}
                      className={`p-3 border border-current border-opacity-20 bg-[#050505] hover:bg-white/[0.05] cursor-pointer transition-all group ${peer.isConnected ? 'border-green-500/50' : ''}`}>
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 shrink-0 bg-green-500/20 rounded-full flex items-center justify-center">
                          <span className="text-green-400 text-xs">
                            {peer.discoveryMethod === 'bluetooth' ? '📶' : peer.discoveryMethod === 'local-network' ? '🌐' : peer.discoveryMethod === 'qr-code' ? '📱' : '🔗'}
                          </span>
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-bold truncate">{peer.name}</span>
                            <span className="text-xs opacity-60 shrink-0">{peer.handle}</span>
                            {peer.isConnected && <span className="text-xs bg-green-500/20 text-green-400 px-1.5 py-0.5 rounded shrink-0">Connected</span>}
                          </div>
                          <div className="text-xs opacity-60 truncate">{peer.discoveryMethod} • Last seen: {new Date(peer.lastSeen).toLocaleTimeString()}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      default: return null;
    }
  };

  const handleJoinRoom = (roomId: string) => {
    const existing = chats.find(c => c.participant.id === roomId);
    if (existing) {
      setActiveChatId(existing.id);
    } else {
      const channel = (geohashChannels as any).channels.get(roomId);
      const roomHistory = geohashChannels.getChannelMessages(roomId);
      const mappedHistory: Message[] = roomHistory.map((m: any) => ({
        id: m.id,
        senderId: m.nodeId || 'unknown',
        senderHandle: m.nodeHandle || `@${String(m.nodeId || 'peer').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'peer'}`,
        text: m.content || '',
        timestamp: m.timestamp || Date.now()
      }));

      const roomChat: Chat = {
        id: `chat-${Date.now()}`,
        type: 'room',
        participant: {
          id: roomId,
          name: channel?.name || roomId.replace('room-', '').replace('_', ' '),
          handle: channel ? `#${channel.name.toLowerCase().replace(/\s+/g, '_')}` : `#${roomId.replace('room-', '')}`,
          avatar: '',
          status: 'Online',
          mood: 'Connected node.'
        },
        lastMessage: mappedHistory.length > 0 ? mappedHistory[mappedHistory.length - 1].text : 'system: joined room.',
        unreadCount: 0,
        messages: mappedHistory.length > 0
          ? mappedHistory
          : [{ id: 'sys-1', senderId: 'system', text: `[SYSTEM] established connection to room_${roomId}`, timestamp: Date.now() }],
        isEncrypted: channel?.isEncrypted || false
      };
      setChats(prev => [roomChat, ...prev]);
      setActiveChatId(roomChat.id);
    }
  };

  // ── Slash commands that act across the app (/join, /msg, /nick) ─────────
  const handleChatCommand = async (cmd: ChatCommand, _chat: Chat): Promise<string | null> => {
    switch (cmd.name) {
      case 'join': {
        const roomId = roomIdFromName(cmd.args[0] || '');
        if (!roomId) return 'usage: /join #room';
        await geohashChannels.joinChannel(roomId);
        handleJoinRoom(roomId);
        return null;
      }
      case 'msg': {
        const [targetArg, ...words] = cmd.args;
        const text = words.join(' ').trim();
        const resolved = resolveRecipient(targetArg || '', loadSavedContacts(), (npub) => {
          const decoded = nip19.decode(npub);
          return decoded.type === 'npub' ? String(decoded.data) : null;
        });
        if (!resolved.ok) return resolved.error;
        const label = resolved.label || contactPolicy.contactLabel(resolved.pubkey);
        handleOpenChat({
          id: resolved.pubkey,
          name: label || `Peer ${resolved.pubkey.slice(0, 8)}`,
          handle: label?.startsWith('@') ? label : `@${(label || resolved.pubkey.slice(0, 8)).replace(/^@/, '')}`,
          avatar: '/icon-192.png',
          status: 'Online'
        });
        if (text) pendingCommandSendRef.current = { participantId: resolved.pubkey, text };
        return null;
      }
      case 'nick': {
        const nick = cleanNick(cmd.rest);
        if (!nick) return 'usage: /nick name (letters, numbers, _; at least 2)';
        handleHandleChange(nick);
        return `you are now @${nick}`;
      }
      default:
        return `/${cmd.name} is not available here.`;
    }
  };

  if (isBooting) {
    return (
      <div className="h-full w-full bg-black flex items-center justify-center p-6 font-mono overflow-hidden">
        <div className="max-w-xl w-full">
          <div className="flex items-center gap-4 mb-8 text-[#00ff41] animate-pulse">
            <i className="fa-solid fa-ghost text-4xl"></i>
            <h1 className="text-4xl font-black uppercase tracking-tighter">XITCHAT_OS</h1>
          </div>
          <div className="space-y-1">
            {bootLogs.map((log, i) => (
              <p key={i} className="text-[10px] text-[#00ff41] opacity-70 animate-in fade-in slide-in-from-left-2">{log}</p>
            ))}
            <div className="w-2 h-4 bg-[#00ff41] animate-pulse mt-4"></div>
          </div>
        </div>
      </div>
    );
  }

  if (showGemmaSetup) {
    return <GemmaSetupView onComplete={handleGemmaSetupComplete} />;
  }

  if (showOnboarding) {
    return (
      <Onboarding
        onComplete={handleOnboardingComplete}
        installPrompt={installPrompt}
        isInstalled={isInstalled}
        onInstallApp={handleInstallApp}
      />
    );
  }

  return (
    <div className="flex flex-col md:flex-row h-full w-full bg-black text-current overflow-hidden selection:bg-current selection:text-black pt-safe"
      style={{ minHeight: '100dvh', WebkitOverflowScrolling: 'touch' }}>
      {realTransportGuard.blocked && (
        <div className="fixed inset-0 z-[250] bg-black/90 backdrop-blur-sm flex items-center justify-center p-6">
          <div className="max-w-xl w-full border-2 border-red-500 bg-[#050505] p-8 text-red-200">
            <h2 className="text-2xl font-black uppercase tracking-wide mb-3 text-red-400">Real Mesh Required</h2>
            <p className="text-sm leading-relaxed mb-6">{realTransportGuard.reason}</p>
            <div className="text-xs opacity-80 mb-6">Required for XitChat offline promise: Bluetooth Mesh and/or WiFi P2P must be active on Android.</div>
            <div className="flex gap-3">
              <button onClick={() => window.location.reload()} className="px-4 py-2 border border-red-400 text-red-300 hover:bg-red-500/10">Retry</button>
              <button onClick={() => setView('settings')} className="px-4 py-2 border border-current border-opacity-40 hover:bg-white/5">Open Settings</button>
            </div>
          </div>
        </div>
      )}

      <Sidebar currentView={view} setView={setView} userAvatar={myAvatar} totalUnread={totalUnread} />

      <div className="flex-1 flex overflow-hidden relative md:pt-0 mobile-content-padding">
        <TransmissionToast transmissions={transmissions} onRemove={handleRemoveTransmission} />

        {isSOSActive && (
          <div className="fixed inset-0 z-[200] bg-red-900/40 backdrop-blur-md flex flex-col items-center justify-center p-8 animate-[pulse_1.5s_infinite]">
            <div className="max-w-md w-full border-4 border-white bg-red-600 p-8 text-white shadow-[0_0_100px_#ff0000]">
              <h2 className="text-4xl font-black uppercase tracking-tighter mb-4 flex items-center gap-4">
                <i className="fa-solid fa-triangle-exclamation animate-bounce"></i> SOS_ACTIVE
              </h2>
              <p className="font-bold text-sm uppercase leading-relaxed mb-8">Emergency signal broadcast to all nodes in Sector 428F.</p>
              <button onClick={() => setIsSOSActive(false)}
                className="w-full bg-white text-red-600 py-6 uppercase font-black tracking-widest text-lg shadow-xl active:scale-95 transition-all">
                DEACTIVATE_PROTOCOL
              </button>
            </div>
          </div>
        )}

        {view === 'chats' && (
          <>
            {isMobile && !activeChatId && (
              <div className="flex-1">
                <ChatList chats={chats} activeChatId={activeChatId} onChatSelect={handleChatSelect} onInviteNode={() => setShowInviteModal(true)} />
              </div>
            )}
            {!isMobile && (
              <div className="w-80 border-r border-current border-opacity-20 bg-[#050505]">
                <ChatList chats={chats} activeChatId={activeChatId} onChatSelect={handleChatSelect} onInviteNode={() => setShowInviteModal(true)} />
              </div>
            )}
            {activeChatId && (
              <ChatWindow
                chat={activeChat}
                allChats={chats}
                myHandle={myHandle}
                aiStreaming={botStreamState.active}
                aiStreamingProvider={botStreamState.provider}
                onSendMessage={handleSendMessage}
                onForwardMessage={handleForwardMessage}
                onReaction={(msgId, emoji) => handleReaction(activeChatId, msgId, emoji)}
                onDeleteMessage={handleDeleteMessage}
                onClearChatHistory={handleClearChatHistory}
                onClose={isMobile ? () => handleChatSelect(null) : undefined}
                className={isMobile ? 'flex-1' : ''}
                onAcceptRequest={handleAcceptRequest}
                onChatCommand={handleChatCommand}
                onBlockSender={handleBlockSender}
                onReportSender={handleReportSender}
                nostrRecipient={activeChat?.participant.id || undefined /* resolved to a verified pubkey in hybridMesh; non-pubkey ids (bots) send nothing */}
              />
            )}
          </>
        )}

        {view === 'map' && <MapView onUserSelect={(user) => setSelectedUser(user)} userLocation={myLocation} />}
        {['apps', 'buzz', 'marketplace', 'tradepost', 'joebanker', 'xc_dashboard', 'gallery', 'rooms', 'games', 'native', 'nostr'].includes(view) && renderServiceView()}

        {(view === 'profile' || view === 'settings') && (
          <ProfileView
            myHandle={myHandle} setMyHandle={handleHandleChange}
            myAvatar={myAvatar} setMyAvatar={setMyAvatar}
            myMood={myMood} setMyMood={setMyMood}
            uptime={uptime} balance={balance} theme={theme} setTheme={setTheme}
            onWipe={handleWipeNode} onSOS={triggerSOS} onClose={() => setView('chats')}
            onUplinkCoreChange={handleUplinkCoreChange}
            installPrompt={installPrompt} isInstalled={isInstalled} onInstallApp={handleInstallApp}
            onMessagePeer={(peer) => handleOpenChat({
              id: peer.pubkey,
              name: peer.label || `Peer ${peer.pubkey.slice(0, 8)}`,
              handle: peer.label?.startsWith('@') ? peer.label : `@${peer.pubkey.slice(0, 8)}`,
              avatar: '/icon-192.png',
              status: 'Online'
            })}
          />
        )}

        {showInviteModal && (
          <div className="fixed inset-0 z-[100] bg-black/95 flex items-center justify-center p-6 animate-in fade-in">
            <div className="max-w-md w-full border-2 border-current bg-[#050505] p-8 shadow-[0_0_50px_currentColor] text-center">
              <h3 className="text-xl font-bold uppercase tracking-widest mb-6 glow-text">invite_peer.exe</h3>
              <p className="text-xs opacity-60 mb-8 italic">Scan your surroundings for active mesh nodes or share your node ID.</p>
              <InvitePanel />
              <button onClick={() => setShowInviteModal(false)} className="terminal-btn active w-full py-4 uppercase font-bold text-xs tracking-widest">close_scanner</button>
            </div>
          </div>
        )}

        {selectedUser && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-black/95 backdrop-blur-md animate-in fade-in duration-300">
            <div className="max-w-xs w-full border-2 border-current border-opacity-30 bg-[#050505] p-8 relative">
              <button onClick={() => setSelectedUser(null)}
                className="absolute -top-4 -right-4 w-10 h-10 border-2 border-current bg-black flex items-center justify-center text-xl font-bold hover:bg-current hover:text-black transition-colors">X</button>
              <div className="flex flex-col items-center mb-8">
                <div className="w-32 h-32 border-2 border-current border-opacity-30 p-1 mb-4 relative bg-black">
                  <img src={selectedUser.avatar} className="w-full h-full object-cover grayscale" alt="" />
                  <div className="absolute -top-4 -right-4 text-4xl animate-bounce">{selectedUser.moodEmoji}</div>
                </div>
                <h3 className="text-2xl font-bold uppercase tracking-tighter glow-text text-white">&lt;{selectedUser.handle}&gt;</h3>
                <p className="text-[10px] opacity-40 font-bold uppercase tracking-widest mt-1 text-white/40">{selectedUser.status}</p>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <button onClick={() => handleOpenChat(selectedUser)} className="terminal-btn active py-4 font-bold uppercase text-[10px] tracking-widest">message</button>
                <button className="terminal-btn py-4 font-bold uppercase text-[10px] tracking-widest"
                  onClick={() => {
                    hybridMesh.sendMessage(`[PING] from ${myHandle} to ${selectedUser.handle}`, selectedUser.id);
                    setSelectedUser(null);
                  }}>ping</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default App;
