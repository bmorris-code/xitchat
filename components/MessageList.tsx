import React, { useEffect, useState } from 'react';
import { openImagePreview } from '../services/safeDom';
import { Message, Chat } from '../types';
import SecureImageView from './SecureImageView';
import SecureMessageView from './SecureMessageView';
import MediaGate from './MediaGate';
import { encryptionService } from '../services/encryptionService';
import { defangLinks, contactPolicy } from '../services/contactPolicy';

interface MessageListProps {
  messages: Message[];
  chat: Chat;
  myHandle: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  onReply: (msg: Message) => void;
  onForward: (msg: Message) => void;
  onReaction: (messageId: string, emoji: string) => void;
  onDelete?: (messageId: string) => void;
  onVerifyPeer?: (peerPk: string, peerLabel?: string) => void;
  getUserColor: (senderId: string) => string;
  reactingToMessageId: string | null;
  setReactingToMessageId: (id: string | null) => void;
  emojis: string[];
  isPeerTyping?: boolean;
}

const MessageList: React.FC<MessageListProps> = ({
  messages,
  chat,
  myHandle,
  scrollRef,
  onReply,
  onForward,
  onReaction,
  onDelete,
  onVerifyPeer,
  getUserColor,
  reactingToMessageId,
  setReactingToMessageId,
  emojis,
  isPeerTyping
}) => {
  const [decryptedTexts, setDecryptedTexts] = useState<Record<string, string>>({});

  useEffect(() => {

  let cancelled = false;

  const decrypt = async () => {

    const updates: Record<string, string> = {};

    for (const msg of messages) {

      if (
        msg.text?.startsWith('[ENCRYPTED]') &&
        msg.encryptedData &&
        !decryptedTexts[msg.id]
      ) {

        try {

          const decrypted =
            await encryptionService.decryptMessage(
              msg.encryptedData,
              msg.senderId
            );

          updates[msg.id] = decrypted;

        } catch {

          updates[msg.id] = '[ENCRYPTED] 🔒';

        }

      }

    }

    if (!cancelled && Object.keys(updates).length > 0) {

      setDecryptedTexts(prev => ({
        ...prev,
        ...updates
      }));

    }

  };

  decrypt();

  return () => {
    cancelled = true;
  };

}, [messages]);

  const renderMessageContent = (msg: Message) => {
    // Determine text: decrypted if available
    const rawText = decryptedTexts[msg.id] || msg.text;
    // Message requests from unknown senders: links are defanged (not tappable)
    // and media is not loaded until the user accepts the request.
    const displayText = chat.isRequest ? defangLinks(rawText) : rawText;

    if (chat.isRequest && (msg.imageUrl || msg.videoUrl)) {
      return (
        <div className="space-y-2">
          {displayText && <p className="text-current break-words">{displayText}</p>}
          <p className="text-[10px] uppercase tracking-widest text-amber-400/80 border border-amber-500/30 bg-amber-500/5 px-2 py-1 inline-block">
            {msg.videoUrl ? 'video' : 'image'} hidden: accept the request to view
          </p>
        </div>
      );
    }

    if (msg.imageUrl) {
      return (
        <div className="space-y-2">
          <p className="text-current break-words">{displayText}</p>
          <MediaGate kind="image">
          <div className="relative group">
            {msg.text?.startsWith('[ENCRYPTED_IMAGE]') ? (
              <SecureImageView
                imageId={`img-${msg.id}`}
                senderId={msg.senderId}
                className="max-w-xs rounded border border-current border-opacity-30"
                onPermissionDenied={() => console.log('Image access denied')}
              />
            ) : (
              <img
                src={msg.imageUrl}
                alt="Shared"
                className="max-w-xs rounded border border-current border-opacity-30 cursor-pointer hover:border-opacity-100 transition-all"
                onClick={() => openImagePreview(msg.imageUrl)}
              />
            )}
            <div className="absolute bottom-2 right-2 bg-black/80 px-2 py-1 rounded text-[8px] opacity-0 group-hover:opacity-100 transition-opacity uppercase tracking-widest">
              Click to expand
            </div>
          </div>
          </MediaGate>
        </div>
      );
    }

    if (msg.videoUrl) {
      return (
        <div className="space-y-2">
          <p className="text-current break-words">{displayText}</p>
          <MediaGate kind="video">
          <div className="relative group">
            <video src={msg.videoUrl} controls preload="none" className="max-w-full rounded border border-current border-opacity-30" />
            <div className="absolute top-2 right-2 bg-black/80 px-2 py-1 rounded text-[8px] uppercase tracking-widest">Video</div>
          </div>
          </MediaGate>
        </div>
      );
    }

    // Local command output (/help, /who, ...): keep line breaks.
    if (msg.senderId === 'system') {
      return <p className="text-[12px] opacity-70 whitespace-pre-wrap break-words font-mono">{displayText}</p>;
    }

    // Plain or encrypted text
    return <SecureMessageView text={displayText} senderId={msg.senderId} encryptedData={msg.encryptedData} />;
  };

  const getProtocolTag = (msg: Message) => {
    if (chat.type === 'room') return 'ROOM';
    if (msg.senderId === 'xit-bot') return 'AI';
    if (msg.senderId === 'system') return 'SYS';
    switch (msg.via) {
      case 'nostr': return 'NOSTR';
      case 'bluetooth': return 'BLUETOOTH';
      case 'wifi': return 'WIFI';
      case 'relay': return 'LAN';
      case 'webrtc': return 'WEBRTC';
      case 'broadcast': return 'LOCAL';
      default: return msg.senderId === 'me' ? 'SENT' : 'MESH';
    }
  };

  const getDeliveryLabel = (msg: Message): string | null => {
    if (msg.senderId !== 'me') return null;
    if (msg.deliveryStatus === 'delivered') return `DELIVERED${msg.deliveryDetail ? `:${String(msg.deliveryDetail).toUpperCase()}` : ''}`;
    if (msg.deliveryStatus === 'failed') return 'FAILED';
    return 'SENDING';
  };

  const getDeliveryClass = (msg: Message): string => {
    if (msg.deliveryStatus === 'delivered') return 'text-[#00ff41] border-[#00ff41]/40 bg-[#00ff41]/10';
    if (msg.deliveryStatus === 'failed') return 'text-red-400 border-red-500/40 bg-red-500/10';
    return 'text-amber-400 border-amber-500/40 bg-amber-500/10';
  };

  const getVerificationTag = (msg: Message): { label: string; className: string } | null => {
    if (msg.senderId === 'me') return null;
    if (!msg.signerPk) return null;
    // VERIFIED = a contact the user added (invite or safety number). Every
    // accepted message is signed, so a valid signature alone proves nothing
    // about who the sender is.
    if (contactPolicy.isVerified(msg.signerPk || '')) return { label: 'VERIFIED', className: 'text-[#00ff41] border-[#00ff41]/40 bg-[#00ff41]/10' };
    // Added (invite link) but the safety number was never checked.
    if (contactPolicy.isKnownContact(msg.signerPk || '')) return { label: 'CONTACT', className: 'text-cyan-300 border-cyan-500/40 bg-cyan-500/10' };
    return { label: 'UNKNOWN SENDER', className: 'text-amber-400 border-amber-500/40 bg-amber-500/10' };
  };

  const isProtocolNoise = (text?: string): boolean => {
    const value = (text || '').trim();
    if (!value) return false;
    return (
      value.startsWith('xitchat-broadcast-v1-') ||
      value.startsWith('xitchat-wifi:') ||
      value.startsWith('xitchat-economy-sync:')
    );
  };

  return (
    <div ref={scrollRef} className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4 relative no-scrollbar">
      <div className="text-[10px] opacity-20 mb-8 font-mono uppercase tracking-[0.3em] text-center border-b border-[#004400] pb-2">
        - session_initialized: {new Date().toLocaleDateString()} -
      </div>

      {messages.filter(msg => !isProtocolNoise(msg.text)).map((msg, index) => (
  <div
    key={`${msg.id}-${msg.timestamp}-${index}`}
    className="group flex flex-col font-mono relative animate-in fade-in slide-in-from-left-2"
  >
          {msg.replyTo && (
            <div className="mb-1 ml-4 border-l-2 border-current border-opacity-20 pl-3 py-1 opacity-40 text-[10px] italic group-hover:opacity-80 transition-opacity">
              <span className="font-bold">&lt;{msg.replyTo.senderHandle}&gt;</span> {msg.replyTo.text.substring(0, 30)}...
            </div>
          )}

          <div className="flex justify-between items-baseline mb-1">
            <div className="flex items-center gap-2">
              <span className={`${getUserColor(msg.senderId)} font-bold`}>
                &lt;{msg.senderId === 'me' ? myHandle : (msg.senderHandle || chat.participant.handle)}&gt;
              </span>
              <span className="opacity-30 text-[9px]">[{new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}]</span>
              <span className="text-[7px] bg-white/5 px-1 rounded opacity-30 uppercase tracking-tighter">{getProtocolTag(msg)}</span>
              {getDeliveryLabel(msg) && (
                <span className={`text-[7px] font-black border px-1 uppercase tracking-tighter ml-1 ${getDeliveryClass(msg)}`}>
                  {getDeliveryLabel(msg)}
                </span>
              )}
              {getVerificationTag(msg) && (
                <span className={`text-[7px] font-black border px-1 uppercase tracking-tighter ml-1 ${getVerificationTag(msg)!.className}`}>
                  {getVerificationTag(msg)!.label}
                </span>
              )}
              {['UNKNOWN SENDER', 'CONTACT'].includes(getVerificationTag(msg)?.label || '') && !chat.isRequest && msg.signerPk && onVerifyPeer && (
                <button
                  onClick={() => onVerifyPeer(msg.signerPk!, msg.senderHandle || chat.participant.handle)}
                  className="text-[7px] font-black border px-1 uppercase tracking-tighter ml-1 text-amber-300 border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10"
                  title="Verify this contact"
                >
                  VERIFY
                </button>
              )}
              {msg.tor && <span className="text-[7px] font-black border border-purple-500 text-purple-500 px-1 uppercase tracking-tighter bg-purple-500/10 ml-1">TOR</span>}
              {msg.pow && <span className="text-[7px] font-black border border-amber-500 text-amber-500 px-1 uppercase tracking-tighter bg-amber-500/10 ml-1">POW</span>}
            </div>

            <div className="hidden group-hover:flex items-center gap-4 opacity-40 transition-opacity">
              <button onClick={() => onReply(msg)} title="Reply" className="hover:text-white hover:opacity-100 transition-all active:scale-90"><i className="fa-solid fa-reply text-[10px]"></i></button>
              <button onClick={() => onForward(msg)} title="Forward" className="hover:text-white hover:opacity-100 transition-all active:scale-90"><i className="fa-solid fa-share text-[10px]"></i></button>
              <button onClick={() => setReactingToMessageId(reactingToMessageId === msg.id ? null : msg.id)} className={`hover:text-white hover:opacity-100 transition-all active:scale-90 ${reactingToMessageId === msg.id ? 'opacity-100 text-white' : ''}`} title="React"><i className="fa-solid fa-face-smile text-[10px]"></i></button>
              {msg.senderId === 'me' && onDelete && (
                <button onClick={() => { if (confirm('Delete this message?')) onDelete(msg.id); }} title="Delete" className="hover:text-red-400 hover:opacity-100 transition-all active:scale-90"><i className="fa-solid fa-trash text-[10px]"></i></button>
              )}
            </div>
          </div>

          {reactingToMessageId === msg.id && (
            <div className="flex gap-2 p-2 bg-[#0a0a0a] border border-current border-opacity-20 mb-2 w-max animate-in slide-in-from-top-1 z-50">
              {emojis.map(e => (
                <button key={e} onClick={() => { onReaction(msg.id, e); setReactingToMessageId(null); }} className="hover:scale-125 hover:bg-white/10 transition-all p-1 rounded-sm">{e}</button>
              ))}
            </div>
          )}

          <div className="flex flex-col gap-2">
            {renderMessageContent(msg)}

            {msg.reactions?.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1">
                {msg.reactions.map((r, ri) => (
                  <button key={ri} onClick={() => onReaction(msg.id, r.emoji)} className={`text-[10px] border px-2 py-0.5 rounded-sm flex items-center gap-1.5 transition-all ${r.users.includes('me') ? 'border-current bg-white/10 glow-text text-white' : 'border-current border-opacity-20 hover:border-opacity-100 hover:bg-white/5'}`}>
                    <span>{r.emoji}</span>
                    <span className="opacity-60 font-bold">{r.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ))}

      {isPeerTyping && (
        <div className="flex items-center gap-2 text-[10px] text-[#00ff41] animate-pulse font-mono italic opacity-60 ml-2">
          <span className="w-1 h-1 bg-[#00ff41] rounded-full"></span>
          <span>&lt;{chat.participant.handle}&gt; is typing...</span>
        </div>
      )}
    </div>
  );
};

export default MessageList;
