import React, { useState, useRef, useEffect } from 'react';
import { Message } from '../types';
import { hybridMesh } from '../services/hybridMesh';
import { parseChatInput, unescapeSlash, commandSuggestions } from '../services/chatCommands';

interface ChatInputProps {
  onSendMessage: (
    text: string,
    options?: {
      replyTo?: Message['replyTo'];
      imageUrl?: string;
      videoUrl?: string;
      nostrRecipient?: string;
    }
  ) => void;
  replyingTo: Message | null;
  setReplyingTo: (msg: Message | null) => void;
  myHandle: string;
  chatId?: string;
  nostrRecipient?: string;
  secureMode: boolean;
  setSecureMode: (mode: boolean) => void;
  encryptionEnabled: boolean;
  setEncryptionEnabled: (enabled: boolean) => void;
  setShowChatSettings: (show: boolean) => void;
  setShowGallery: (show: boolean) => void;
  imageInputRef: React.RefObject<HTMLInputElement>;
  videoInputRef: React.RefObject<HTMLInputElement>;
  handleFileChange: (e: React.ChangeEvent<HTMLInputElement>, type: 'image' | 'video') => void;
  emojis: string[];
  /** Slash commands are handed here and never sent as messages. */
  onCommand?: (input: string) => void;
  /** Which commands to suggest. */
  chatKind?: 'dm' | 'room' | 'bot';
}

const ChatInput: React.FC<ChatInputProps> = ({
  onSendMessage,
  replyingTo,
  setReplyingTo,
  myHandle,
  chatId,
  nostrRecipient,
  secureMode,
  setSecureMode,
  encryptionEnabled,
  setEncryptionEnabled,
  setShowChatSettings,
  setShowGallery,
  imageInputRef,
  videoInputRef,
  handleFileChange,
  emojis,
  onCommand,
  chatKind = 'dm'
}) => {
  const [inputText, setInputText] = useState('');
  const [showEmojiMenu, setShowEmojiMenu] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // ---------------- Typing indicator ----------------
  const broadcastTyping = (typing: boolean) => {
    // Private to this contact (gift-wrapped, direct links only). Never
    // broadcast: a public typing event would reveal who is chatting with whom.
    void hybridMesh.sendTyping(nostrRecipient, typing).catch(() => {});
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setInputText(e.target.value);

    // Typing a command is not "typing a message": don't signal the peer.
    if (e.target.value.trimStart().startsWith('/') && !e.target.value.trimStart().startsWith('//')) return;

    if (!isTyping) {
      setIsTyping(true);
      broadcastTyping(true);
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      setIsTyping(false);
      broadcastTyping(false);
    }, 3000);
  };

  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (isTyping) broadcastTyping(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------- Send message ----------------
  const handleSend = (e?: React.FormEvent) => {
    e?.preventDefault();
    const raw = inputText.trim();
    if (!raw) return;

    // Slash commands run locally and are never sent.
    if (onCommand && parseChatInput(raw).kind !== 'text') {
      onCommand(raw);
      setInputText('');
      setIsTyping(false);
      broadcastTyping(false);
      return;
    }
    const text = unescapeSlash(raw);

    onSendMessage(text, {
      replyTo: replyingTo ? { id: replyingTo.id, senderHandle: replyingTo.senderHandle || '', text: replyingTo.text } : undefined,
      nostrRecipient
    });

    setInputText('');
    setReplyingTo(null);
    setIsTyping(false);
    broadcastTyping(false);
  };

  // ---------------- Emoji ----------------
  const insertEmoji = (emoji: string) => {
    setInputText(prev => prev + emoji);
    setShowEmojiMenu(false);
  };

  // ---------------- Camera capture ----------------
  const capturePhoto = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      imageInputRef.current?.click();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      const video = document.createElement('video');
      video.srcObject = stream;
      await video.play();

      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(video, 0, 0);

      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], 'camera_capture.jpg', { type: 'image/jpeg' });
      handleFileChange({ target: { files: [file] } } as any, 'image');

      stream.getTracks().forEach(track => track.stop());
    } catch {
      imageInputRef.current?.click();
    }
  };

  // ---------------- Share location ----------------
  const shareLocation = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      pos => onSendMessage(`≡ƒôì Location: ${pos.coords.latitude.toFixed(6)}, ${pos.coords.longitude.toFixed(6)}`),
      () => onSendMessage('≡ƒôì Location sharing denied')
    );
  };

  return (
    <div className="bg-black border-t border-[#004400] relative z-40 pb-safe">
      {/* Reply banner */}
      {replyingTo && (
        <div className="absolute bottom-full left-0 right-0 bg-white/[0.05] border-t border-current p-2 flex justify-between items-center animate-in slide-in-from-bottom-2">
          <div className="flex items-center gap-2 overflow-hidden">
            <i className="fa-solid fa-reply text-[10px] opacity-50"></i>
            <p className="text-[10px] truncate opacity-80 uppercase tracking-tighter font-bold">
              replying to <span className="text-white">&lt;{replyingTo.senderHandle || myHandle}&gt;</span>
            </p>
          </div>
          <button onClick={() => setReplyingTo(null)} className="text-[10px] uppercase font-bold opacity-50 hover:opacity-100 px-2 underline decoration-dotted">cancel</button>
        </div>
      )}

      {/* Slash command hints */}
      {onCommand && commandSuggestions(inputText, chatKind).length > 0 && (
        <div className="absolute bottom-full left-3 right-3 mb-1 bg-[#0a0a0a] border border-current border-opacity-40 z-50 font-mono text-[11px] shadow-2xl">
          {commandSuggestions(inputText, chatKind).map(c => (
            <button
              key={c.name}
              type="button"
              onClick={() => setInputText(`/${c.name} `)}
              className="w-full text-left px-3 py-1.5 hover:bg-white/10 flex gap-3"
            >
              <span className="text-[#00ff41] shrink-0">{c.usage}</span>
              <span className="opacity-50 truncate">{c.summary}</span>
            </button>
          ))}
        </div>
      )}

      {/* Emoji picker */}
      {showEmojiMenu && (
        <div className="absolute bottom-full left-4 mb-2 bg-[#0a0a0a] border border-current p-2 z-50 animate-in fade-in slide-in-from-bottom-2 grid grid-cols-6 gap-1 shadow-2xl">
          {emojis.map(e => (
            <button key={e} onClick={() => insertEmoji(e)} className="p-3 hover:bg-white/10 transition-all text-xl rounded-sm">{e}</button>
          ))}
        </div>
      )}

      {/* Media & action buttons */}
      <div className="flex items-center gap-2 px-3 pt-2 pb-2 opacity-60 hover:opacity-100 transition-opacity">
        <button onClick={() => setShowEmojiMenu(!showEmojiMenu)} className="p-2 rounded hover:bg-white/10 transition-all" title="Emoji"><i className="fa-solid fa-face-smile"></i></button>
        <button onClick={() => setShowGallery(true)} className="p-2 rounded hover:bg-white/10 transition-all" title="Gallery"><i className="fa-solid fa-images"></i></button>
        <button onClick={() => imageInputRef.current?.click()} className="p-2 rounded hover:bg-white/10 transition-all" title="Photo"><i className="fa-solid fa-image"></i></button>
        <button onClick={() => videoInputRef.current?.click()} className="p-2 rounded hover:bg-white/10 transition-all" title="Video"><i className="fa-solid fa-video"></i></button>
        <button onClick={capturePhoto} className="p-2 rounded hover:bg-white/10 transition-all" title="Take Photo"><i className="fa-solid fa-camera"></i></button>
        <button onClick={shareLocation} className="p-2 rounded hover:bg-white/10 transition-all" title="Share Location"><i className="fa-solid fa-location-dot"></i></button>
      </div>

      {/* Input form */}
      <form onSubmit={handleSend} className="relative flex items-center px-3 pb-6">
        <div className="text-[#00ff41] font-bold text-lg mr-2 glow-text">&gt;</div>
        <input
          type="text"
          value={inputText}
          onChange={handleInputChange}
          placeholder="type message..."
          className="flex-1 bg-transparent border-none py-2 px-1 text-[16px] md:text-[14px] text-white focus:ring-0 focus:outline-none placeholder-current placeholder-opacity-20 font-mono"
        />

        <div className="flex items-center gap-1 mr-2">
          <button type="button" onClick={() => setSecureMode(!secureMode)} className={`p-1.5 rounded transition-all ${secureMode ? 'text-green-400 hover:bg-green-400/20' : 'text-red-400 hover:bg-red-400/20'}`} title={secureMode ? 'Secure Mode ON' : 'Secure Mode OFF'}>
            <i className={`fas fa-shield-alt text-xs ${secureMode ? 'animate-pulse' : ''}`}></i>
          </button>
          <button type="button" onClick={() => setEncryptionEnabled(!encryptionEnabled)} className={`p-1.5 rounded transition-all ${encryptionEnabled ? 'text-blue-400 hover:bg-blue-400/20' : 'text-gray-400 hover:bg-gray-400/20'}`} title={encryptionEnabled ? 'Encryption ON' : 'Encryption OFF'}>
            <i className="fas fa-lock text-xs"></i>
          </button>
          <button type="button" onClick={() => setShowChatSettings(true)} className="p-1.5 rounded hover:bg-white/10 transition-all" title="Chat Settings">
            <i className="fas fa-cog text-xs"></i>
          </button>
        </div>

        <button type="submit" disabled={!inputText.trim()} className="terminal-btn h-9 min-h-0 px-2 disabled:opacity-20 group">
          <i className="fa-solid fa-paper-plane group-hover:translate-x-1 transition-transform"></i>
        </button>
      </form>
    </div>
  );
};

export default ChatInput;
