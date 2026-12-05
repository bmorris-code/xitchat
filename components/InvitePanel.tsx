import React, { useEffect, useState } from 'react';
import { buildMyContactInvite } from '../services/contactInvite';

/**
 * The user's real identity for sharing: short public key plus an invite link
 * that adds them as a contact. Replaces the old placeholder "node id".
 */
const InvitePanel: React.FC = () => {
  const [pubkey, setPubkey] = useState('');
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState<'key' | 'link' | null>(null);

  useEffect(() => {
    let cancelled = false;
    buildMyContactInvite()
      .then(({ payload, urls }) => {
        if (cancelled) return;
        setPubkey(payload.id);
        // The web app imports ?c= invites directly (App.tsx). connect.html only
        // deep-links into the Android app, so it can't add a contact on the web.
        const isNative = !!(window as any).Capacitor?.isNativePlatform?.();
        const webOrigin = isNative ? 'https://xitchat.vercel.app' : window.location.origin;
        setLink(`${webOrigin}/?c=${encodeURIComponent(urls.encoded)}`);
      })
      .catch(() => {
        if (!cancelled) setPubkey(localStorage.getItem('xitchat_pubkey') || '');
      });
    return () => { cancelled = true; };
  }, []);

  const copy = async (what: 'key' | 'link', value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* clipboard unavailable */ }
  };

  const shortKey = pubkey ? `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}` : 'loading…';

  return (
    <div className="p-4 border border-current border-dashed mb-8 space-y-3 text-left">
      <div>
        <p className="text-[10px] opacity-40 uppercase tracking-[0.3em] mb-1">your_public_key</p>
        <p className="text-lg font-black text-white break-all">{shortKey}</p>
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => copy('link', link)}
          disabled={!link}
          className="terminal-btn flex-1 py-2 text-[10px] uppercase font-bold disabled:opacity-30"
        >
          {copied === 'link' ? 'link copied' : 'copy invite link'}
        </button>
        <button
          onClick={() => copy('key', pubkey)}
          disabled={!pubkey}
          className="terminal-btn flex-1 py-2 text-[10px] uppercase font-bold disabled:opacity-30"
        >
          {copied === 'key' ? 'key copied' : 'copy full key'}
        </button>
      </div>
      <p className="text-[9px] opacity-40 lowercase">
        whoever opens your invite link adds you as a contact. compare safety numbers in chat to verify each other.
      </p>
    </div>
  );
};

export default InvitePanel;
