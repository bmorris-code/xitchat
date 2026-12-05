import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Chat, Message } from '../types';
import { encryptionService } from '../services/encryptionService';
import { localStorageService } from '../services/localStorageService';
import ChatSettings from './ChatSettings';
import ChatHeader from './ChatHeader';
import MessageList from './MessageList';
import ChatInput from './ChatInput';
import MediaGallery from './MediaGallery';
import ForwardModal from './ForwardModal';
import VerifyPeerModal from './verify-peer-modal';
import { getGeohashChannelsInstance, GeohashMessage } from '../services/geohashChannels';
import { parseChatInput, helpText, recentSpeakers, roomPrefs, type ChatCommand } from '../services/chatCommands';

// ── FIX #4: removed unused generateUUID — crypto.randomUUID or Date.now fallback
// is used inline if needed ──

interface ChatWindowProps {
  chat: Chat | null;
  allChats: Chat[];
  myHandle: string;
  aiStreaming?: boolean;
  aiStreamingProvider?: string;
  onSendMessage: (text: string, options?: {
    imageUrl?: string;
    videoUrl?: string;
    replyTo?: Message['replyTo'];
    nostrRecipient?: string;
    encryptedData?: any;
  }) => void;
  onForwardMessage: (message: Message, targetChatId: string) => void;
  onReaction: (messageId: string, emoji: string) => void;
  onDeleteMessage?: (messageId: string) => void;
  onClose?: () => void;
  onClearChatHistory?: (chatId: string) => void;
  className?: string;
  nostrRecipient?: string;
  onAcceptRequest?: (chatId: string) => void;
  onBlockSender?: (chatId: string) => void;
  /** App-level slash commands (/join, /msg, /nick). Returns a notice to show, or null. */
  onChatCommand?: (command: ChatCommand, chat: Chat) => Promise<string | null> | string | null;
  onReportSender?: (chatId: string) => void;
}

const ChatWindow: React.FC<ChatWindowProps> = ({
  chat,
  allChats,
  myHandle,
  aiStreaming = false,
  aiStreamingProvider = 'auto',
  onSendMessage,
  onForwardMessage,
  onReaction,
  onDeleteMessage,
  onClose,
  onClearChatHistory,
  className = "",
  nostrRecipient,
  onAcceptRequest,
  onBlockSender,
  onChatCommand,
  onReportSender
}) => {
  const [chatMessages, setChatMessages] = useState<GeohashMessage[]>([]);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [showForwardTarget, setShowForwardTarget] = useState<Message | null>(null);
  const [showChatSettings, setShowChatSettings] = useState(false);
  const [showGallery, setShowGallery] = useState(false);
  const [chatTheme, setChatTheme] = useState('default');
  const [chatBackground, setChatBackground] = useState('black');
  const [encryptionEnabled, setEncryptionEnabled] = useState(true);
  const [secureMode, setSecureMode] = useState(true);
  const [reactingToMessageId, setReactingToMessageId] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [verifyPeerPk, setVerifyPeerPk] = useState<string | null>(null);
  const [verifyPeerLabel, setVerifyPeerLabel] = useState<string | undefined>(undefined);
  // Output of local slash commands (/help, /who, ...): shown in this chat only, never sent.
  const [localNotices, setLocalNotices] = useState<Message[]>([]);
  // Bumped when room mutes / clears change so the filtered list re-renders.
  const [roomPrefsVersion, setRoomPrefsVersion] = useState(0);

  // ── FIX #4: removed uploadProgress Map state — was never rendered,
  // isUploading bool is sufficient to guard the UI ──

  const scrollRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  // ── FIX #1: use a ref so the instance is stable per component mount,
  // not created at module level where it fires before React is ready ──
  const geohashChannelsRef = useRef(getGeohashChannelsInstance());

  const emojis = ['🙂', '😎', '😜', '🔥', '💀', '👽', '👾', '🚀', '❤️', '👍', '👎', '✨'];

  // Convert GeohashMessage[] to Message[] for MessageList component
  const convertGeohashMessages = (geohashMsgs: GeohashMessage[]): Message[] => {
    return geohashMsgs.map(msg => ({
      id: msg.id,
      senderId: msg.nodeId,
      senderHandle: msg.nodeHandle,
      text: msg.content,
      timestamp: msg.timestamp,
      deliveryStatus: 'delivered' as const,
      type: msg.type
    }));
  };

  // Subscribe to geohash channel messages for the current chat
  useEffect(() => {
    if (!chat) return;
    const gc = geohashChannelsRef.current;

    // For room-type chats the geohash channel key is participant.id (e.g. 'room-gen'),
    // not the Chat UI id (e.g. 'chat-1775895866335').
    let channelKey = chat.type === 'room' ? chat.participant.id : chat.id;

    // If the direct key yields no messages, try to resolve via name-match against known channels.
    // This handles the case where participant.id doesn't yet match the actual channel ID
    // (e.g. before the first send triggers ID alignment in handleSendMessage).
    let msgs = gc.getChannelMessages(channelKey);
    if (msgs.length === 0 && chat.type === 'room') {
      const nearbyChannels = gc.getNearbyChannels();
      const matched = nearbyChannels.find(ch =>
        ch.id !== channelKey && (
          ch.name.toLowerCase().includes(chat.participant.name.toLowerCase()) ||
          chat.participant.name.toLowerCase().includes(ch.name.toLowerCase())
        )
      );
      if (matched) {
        channelKey = matched.id;
        msgs = gc.getChannelMessages(channelKey);
      }
    }
    console.log(`[CW] Loaded ${msgs.length} messages for channel ${channelKey}`);
    setChatMessages(msgs);

    const unsubReceived = gc.subscribe('messageReceived', (msg: GeohashMessage) => {
      console.log(`[CW] Received: ch=${msg.channelId} key=${channelKey} from=${msg.nodeHandle}`);
      if (msg.channelId === channelKey) {
        setChatMessages(prev => prev.some(m => m.id === msg.id) ? prev : [...prev, msg]);
      }
    });

    const unsubSent = gc.subscribe('messageSent', (msg: GeohashMessage) => {
      console.log(`[CW] Sent: ch=${msg.channelId} key=${channelKey} from=${msg.nodeHandle}`);
      if (msg.channelId === channelKey) {
        setChatMessages(prev => prev.some(m => m.id === msg.id) ? prev : [...prev, msg]);
      }
    });

    const unsubDeleted = gc.subscribe('messageDeleted', ({ channelId, messageId }: { channelId: string, messageId: string }) => {
      if (channelId === channelKey) {
        setChatMessages(prev => prev.filter(m => m.id !== messageId));
      }
    });

    return () => {
      unsubReceived();
      unsubSent();
      unsubDeleted();
    };
  }, [chat?.id, chat?.participant?.id, chat?.type]);

  // Scroll to bottom when messages update
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [chat?.messages, chatMessages, chat?.type]);

  useEffect(() => { setLocalNotices([]); }, [chat?.id]);

  const addNotice = (text: string) => {
    setLocalNotices(prev => [...prev, {
      id: `notice-${Date.now()}-${prev.length}`,
      senderId: 'system',
      senderHandle: 'system',
      text,
      timestamp: Date.now()
    }]);
  };

  const chatKind: 'dm' | 'room' | 'bot' =
    chat?.type === 'room' ? 'room' : chat?.participant?.id === 'xit-bot' ? 'bot' : 'dm';

  // Room messages after local filters: /mute and /clear (this device only).
  const visibleRoomMessages = useMemo(() => {
    if (chat?.type !== 'room') return [] as Message[];
    const clearedAt = roomPrefs.clearedAt(chat.participant.id);
    return convertGeohashMessages(chatMessages).filter(m =>
      m.timestamp > clearedAt && !(m.senderId !== 'me' && roomPrefs.isMuted(m.senderId, m.senderHandle))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages, chat?.type, chat?.participant?.id, roomPrefsVersion]);

  const handleCommand = async (input: string) => {
    if (!chat) return;
    const parsed = parseChatInput(input);
    if (parsed.kind === 'unknown') {
      addNotice(`unknown command /${parsed.name}. Type /help for the list.`);
      return;
    }
    if (parsed.kind !== 'command') return;
    const cmd = parsed.command;
    const target = cmd.args[0];

    switch (cmd.name) {
      case 'help':
        addNotice(helpText(chatKind));
        return;
      case 'me':
        if (!cmd.rest) { addNotice('usage: /me action'); return; }
        await handleSendMessage(`* ${myHandle.replace(/^@/, '')} ${cmd.rest}`);
        return;
      case 'who': {
        if (chatKind !== 'room') { addNotice('/who works in rooms.'); return; }
        const people = recentSpeakers(visibleRoomMessages);
        addNotice(people.length ? `recently here (${people.length}):\n${people.join('  ')}` : 'nobody has spoken here yet.');
        return;
      }
      case 'mute':
      case 'unmute': {
        if (chatKind !== 'room') { addNotice(`/${cmd.name} works in rooms. In a private chat use /block.`); return; }
        if (!target) { addNotice(`usage: /${cmd.name} @name`); return; }
        if (cmd.name === 'mute') {
          const t = roomPrefs.mute(target);
          addNotice(t ? `muted ${target}: their room messages are hidden on this device. /unmute ${target} to undo.` : `usage: /mute @name`);
        } else {
          addNotice(roomPrefs.unmute(target) ? `unmuted ${target}.` : `${target} was not muted.`);
        }
        setRoomPrefsVersion(v => v + 1);
        return;
      }
      case 'clear':
        if (chatKind === 'room') {
          roomPrefs.markCleared(chat.participant.id);
          setRoomPrefsVersion(v => v + 1);
        } else {
          onClearChatHistory?.(chat.id);
        }
        setLocalNotices([]);
        addNotice('chat cleared on this device.');
        return;
      case 'block':
        if (chatKind !== 'dm' || !/^[0-9a-f]{64}$/i.test(chat.participant.id)) {
          addNotice(chatKind === 'room' ? 'in rooms use /mute @name. /block works in private chats.' : 'nothing to block here.');
          return;
        }
        onBlockSender?.(chat.id);
        return;
      default: {
        // /join, /msg, /nick are app-level.
        if (!onChatCommand) { addNotice(`/${cmd.name} is not available here.`); return; }
        try {
          const notice = await onChatCommand(cmd, chat);
          if (notice) addNotice(notice);
        } catch (err) {
          addNotice(`/${cmd.name} failed: ${err instanceof Error ? err.message : 'error'}`);
        }
      }
    }
  };

  const handleSendMessage = async (
    text: string,
    options?: { imageUrl?: string; videoUrl?: string; mediaId?: string }
  ) => {
    if (!chat) return;
    // ── FIX #2: allow empty text when media is provided (gallery image sends) ──
    if (!text && !options?.imageUrl && !options?.videoUrl) return;

    onSendMessage(text, {
      imageUrl: options?.imageUrl,
      videoUrl: options?.videoUrl,
      replyTo: replyingTo
        ? { senderHandle: replyingTo.senderHandle, text: replyingTo.text }
        : undefined,
      nostrRecipient,
      encryptedData: undefined
    });

    if (replyingTo) setReplyingTo(null);
  };

  const handleFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
    type: 'image' | 'video'
  ) => {
    const file = e.target.files?.[0];
    if (!file || isUploading) return;

    setIsUploading(true);

    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = event.target?.result as string;

      if (type === 'image') {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          const maxDim = 1200;
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width > height) { height = (height * maxDim) / width; width = maxDim; }
            else { width = (width * maxDim) / height; height = maxDim; }
          }
          canvas.width = width;
          canvas.height = height;
          ctx?.drawImage(img, 0, 0, width, height);
          const compressed = canvas.toDataURL('image/jpeg', 0.8);
          handleSendMessage(`📎 Image: ${file.name}`, { imageUrl: compressed });
          setIsUploading(false);
        };
        img.src = dataUrl;
      } else {
        handleSendMessage(`📎 Video: ${file.name}`, { videoUrl: dataUrl });
        setIsUploading(false);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const getChatBackgroundClass = () => {
    const bgMap: Record<string, string> = {
      black: 'bg-black', 'dark-gray': 'bg-gray-900', navy: 'bg-blue-950',
      forest: 'bg-green-950', burgundy: 'bg-red-950', charcoal: 'bg-gray-800'
    };
    return bgMap[chatBackground] || 'bg-black';
  };

  const getChatThemeClass = () => {
    const themeMap: Record<string, string> = {
      default: '', ocean: 'text-cyan-400', sunset: 'text-amber-400',
      matrix: 'text-[#00ff41]', blood: 'text-red-400', purple: 'text-purple-400'
    };
    return themeMap[chatTheme] || '';
  };

  const getUserColor = (senderId: string) => {
    if (senderId === 'me') return 'text-current';
    if (senderId === 'xit-bot') return 'text-cyan-400';
    if (senderId === 'system') return 'text-white opacity-40 italic';
    return 'text-orange-400';
  };

  if (!chat) {
    return (
      <div className={`flex-1 hidden md:flex flex-col items-center justify-center text-current opacity-30 gap-4 ${className}`}>
        <i className="fa-solid fa-slash text-4xl"></i>
        <p className="text-[10px] font-bold uppercase tracking-[0.2em]">waiting for peer connection...</p>
      </div>
    );
  }

  return (
    <div className={`flex-1 flex flex-col ${getChatBackgroundClass()} relative pt-safe ${className}`}>
      <input type="file" accept="image/*" className="hidden" ref={imageInputRef} onChange={(e) => handleFileChange(e, 'image')} />
      <input type="file" accept="video/*" className="hidden" ref={videoInputRef} onChange={(e) => handleFileChange(e, 'video')} />

      <ChatHeader
        chat={chat}
        myHandle={myHandle}
        aiStreaming={aiStreaming}
        aiStreamingProvider={aiStreamingProvider}
        secureMode={secureMode}
        encryptionEnabled={encryptionEnabled}
        onToggleSecureMode={() => setSecureMode(!secureMode)}
        onToggleEncryption={() => setEncryptionEnabled(!encryptionEnabled)}
        onClose={onClose}
        getChatThemeClass={getChatThemeClass}
        getUserColor={getUserColor}
      />

      <MessageList
        messages={[...(chat?.type === 'room' ? visibleRoomMessages : chat?.messages || []), ...localNotices]}
        chat={chat}
        myHandle={myHandle}
        scrollRef={scrollRef}
        onReply={setReplyingTo}
        onForward={setShowForwardTarget}
        onReaction={onReaction}
        onDelete={onDeleteMessage}
        onVerifyPeer={(peerPk, peerLabel) => {
          setVerifyPeerPk(peerPk);
          setVerifyPeerLabel(peerLabel);
        }}
        getUserColor={getUserColor}
        reactingToMessageId={reactingToMessageId}
        setReactingToMessageId={setReactingToMessageId}
        emojis={emojis}
        isPeerTyping={chat.isTyping}
      />

      {chat.isRequest ? (
        <div className="border-t border-amber-500/40 bg-amber-500/5 p-4 space-y-3 font-mono">
          <p className="text-[11px] font-bold uppercase tracking-widest text-amber-300">
            message request: unknown sender
          </p>
          <p className="text-[11px] text-white/70 leading-relaxed">
            You haven't added this person. They can't see that you read this. Links are disabled and images are
            hidden. Be careful with urgent messages or links: they're a common scam.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => onAcceptRequest?.(chat.id)}
              className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold"
            >
              accept
            </button>
            <button
              onClick={() => { if (confirm('Block this sender? You will not receive anything from them again.')) onBlockSender?.(chat.id); }}
              className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold text-red-400 border-red-500/50"
            >
              block
            </button>
            <button
              onClick={() => { if (confirm('Report and block this sender?')) onReportSender?.(chat.id); }}
              className="terminal-btn px-3 py-2 text-[10px] uppercase font-bold text-red-400 border-red-500/50"
            >
              report
            </button>
          </div>
        </div>
      ) : (
      <ChatInput
        onSendMessage={handleSendMessage}
        onCommand={handleCommand}
        chatKind={chatKind}
        replyingTo={replyingTo}
        setReplyingTo={setReplyingTo}
        myHandle={myHandle}
        nostrRecipient={nostrRecipient}
        secureMode={secureMode}
        setSecureMode={setSecureMode}
        encryptionEnabled={encryptionEnabled}
        setEncryptionEnabled={setEncryptionEnabled}
        setShowChatSettings={setShowChatSettings}
        setShowGallery={setShowGallery}
        imageInputRef={imageInputRef}
        videoInputRef={videoInputRef}
        handleFileChange={handleFileChange}
        emojis={emojis}
      />
      )}

      <MediaGallery
        isOpen={showGallery}
        onClose={() => setShowGallery(false)}
        onSelect={(img) => {
          // ── FIX #2: empty string text is now allowed when imageUrl is present ──
          handleSendMessage('', { imageUrl: img.url });
          setShowGallery(false);
        }}
        sampleImages={[]}
        imageInputRef={imageInputRef}
        videoInputRef={videoInputRef}
      />

      <ForwardModal
        isOpen={!!showForwardTarget}
        onClose={() => setShowForwardTarget(null)}
        onForward={onForwardMessage}
        allChats={allChats}
        currentChatId={chat.id}
        message={showForwardTarget}
      />

      {showChatSettings && (
        <ChatSettings
          chat={chat}
          isOpen={showChatSettings}
          onClose={() => setShowChatSettings(false)}
          onClearHistory={() => onClearChatHistory?.(chat.id)}
          onMuteToggle={(muted) => console.log('Muted:', muted)}
          onThemeChange={setChatTheme}
          onBackgroundChange={setChatBackground}
        />
      )}

      <VerifyPeerModal
        isOpen={!!verifyPeerPk}
        peerPk={verifyPeerPk}
        peerLabel={verifyPeerLabel}
        onClose={() => {
          setVerifyPeerPk(null);
          setVerifyPeerLabel(undefined);
        }}
      />
    </div>
  );
};

export default ChatWindow;
