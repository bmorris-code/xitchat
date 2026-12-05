
import { myHandleRaw } from '../services/displayName';
import React, { useState, useEffect, useMemo } from 'react';
import { xcEconomy } from '../services/xcEconomy';
import { listenPublicEvents, signTemplate, publishPublicEvent, tagValue, tagValues, coarseGeohash } from '../services/publicEvents';
import { contactPolicy, defangLinks } from '../services/contactPolicy';

// The Buzz: public posts from real XitChat users only. Every post received is
// a signed mesh/Nostr event; the author shown is the verified signer, never a
// name claimed inside the post. There is no AI-generated content here.

type PostCategory = 'NEWS' | 'GOSSIP' | 'UPDATE';
type FilterCategory = 'ALL' | PostCategory;

interface Shoutout {
  id: string;
  snippet: string;
  category: PostCategory;
  createdAt: number;
  authorPubkey: string;
  user: { name: string; handle: string };
  isLiked?: boolean;
  isMine?: boolean;
}

const STORAGE_KEY = 'xitchat_buzz_posts_v1';
const MAX_POSTS = 200;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TEXT = 1000;
const CATEGORIES: PostCategory[] = ['NEWS', 'GOSSIP', 'UPDATE'];

const cleanText = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

const prunePosts = (posts: Shoutout[]): Shoutout[] => {
  const now = Date.now();
  const seen = new Set<string>();
  return posts
    .filter(p => p && p.id && now - p.createdAt < MAX_AGE_MS && !contactPolicy.isBlocked(p.authorPubkey))
    .filter(p => (seen.has(p.id) ? false : (seen.add(p.id), true)))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_POSTS);
};

const loadPosts = (): Shoutout[] => {
  try { return prunePosts(JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')); } catch { return []; }
};

const savePosts = (posts: Shoutout[]) => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(posts)); } catch { /* storage full */ }
};

/** Turn a received buzz_item into a post, trusting only the verified signer. */
const fromMeshItem = (detail: any, myPubkey: string): Shoutout | null => {
  const authorPubkey = String(detail?.senderPubkey || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(authorPubkey)) return null; // unsigned / unverifiable
  if (contactPolicy.isBlocked(authorPubkey)) return null;
  const snippet = cleanText(detail?.snippet, MAX_TEXT);
  const id = cleanText(detail?.id, 100);
  if (!snippet || !id) return null;
  const category = CATEGORIES.includes(detail?.category) ? detail.category : 'GOSSIP';
  const claimedTs = Number(detail?.createdAt);
  const createdAt = Number.isFinite(claimedTs) && claimedTs <= Date.now() + 60_000 ? claimedTs : Date.now();
  const label = contactPolicy.contactLabel(authorPubkey);
  const claimedHandle = cleanText(detail?.user?.handle, 32);
  const handle = label || (claimedHandle ? `${claimedHandle.startsWith('@') ? '' : '@'}${claimedHandle}` : `@${authorPubkey.slice(0, 8)}`);
  return {
    id: `${authorPubkey.slice(0, 16)}:${id}`, // ids are namespaced by author, so nobody can overwrite another's post
    snippet,
    category,
    createdAt,
    authorPubkey,
    user: { name: label || cleanText(detail?.user?.name, 40) || handle, handle },
    isMine: authorPubkey === myPubkey
  };
};

// Buzz posts are stored (regular) Nostr events so people who open Buzz later
// still see them; ephemeral mesh events only reached whoever was looking.
const BUZZ_KIND = 1;
const BUZZ_TAG = 'xitchat-buzz';

/** A signed buzz event (already signature-checked and block-filtered by publicEvents). */
const fromEvent = (ev: { id: string; pubkey: string; created_at: number; content: string; tags: string[][] }, myPubkey: string): Shoutout | null => {
  const authorPubkey = String(ev.pubkey || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(authorPubkey) || contactPolicy.isBlocked(authorPubkey)) return null;
  const snippet = cleanText(ev.content, MAX_TEXT);
  if (!snippet) return null;
  const cat = String(tagValue(ev as any, 'category') || '').toUpperCase();
  const category = (CATEGORIES as string[]).includes(cat) ? (cat as PostCategory) : 'GOSSIP';
  const createdAt = Math.min(Number(ev.created_at) * 1000, Date.now());
  const label = contactPolicy.contactLabel(authorPubkey);
  const claimed = cleanText(tagValue(ev as any, 'handle'), 32).replace(/^@/, '');
  const handle = label || (claimed ? `@${claimed}` : `@${authorPubkey.slice(0, 8)}`);
  return {
    id: `${authorPubkey.slice(0, 16)}:${ev.id}`,
    snippet,
    category,
    createdAt,
    authorPubkey,
    user: { name: label || handle, handle },
    isMine: authorPubkey === myPubkey
  };
};

const timeAgo = (ts: number) => {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
};

interface BuzzViewProps {
  onBack?: () => void;
}

const BuzzView: React.FC<BuzzViewProps> = ({ onBack }) => {
  const myPubkey = (localStorage.getItem('xitchat_pubkey') || '').toLowerCase();
  const [shoutouts, setShoutouts] = useState<Shoutout[]>(() => loadPosts());
  const [currentFilter, setCurrentFilter] = useState<FilterCategory>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [showPostModal, setShowPostModal] = useState(false);
  const [newBuzzText, setNewBuzzText] = useState('');
  const [newBuzzCat, setNewBuzzCat] = useState<PostCategory>('GOSSIP');
  const [showOptionsMenu, setShowOptionsMenu] = useState<string | null>(null);
  const [showShareModal, setShowShareModal] = useState<string | null>(null);
  const [copyToast, setCopyToast] = useState<string | null>(null);

  const myName = localStorage.getItem('xitchat_name') || 'Anonymous';
  const rawHandle = myHandleRaw();
  const myHandle = rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`;

  const toast = (msg: string) => {
    setCopyToast(msg);
    setTimeout(() => setCopyToast(null), 2500);
  };

  const updatePosts = (fn: (prev: Shoutout[]) => Shoutout[]) => {
    setShoutouts(prev => {
      const next = prunePosts(fn(prev));
      savePosts(next);
      return next;
    });
  };

  useEffect(() => {
    const handleMeshItem = (event: any) => {
      const post = fromMeshItem(event.detail, myPubkey);
      if (!post) return;
      updatePosts(prev => (prev.some(p => p.id === post.id) ? prev : [post, ...prev]));
    };
    const handlePolicyChange = () => updatePosts(prev => prev); // re-prune after a block
    // Stored buzz events: the last 7 days on open, then live.
    const stopListening = listenPublicEvents(
      { kinds: [BUZZ_KIND], '#t': [BUZZ_TAG], since: Math.floor((Date.now() - MAX_AGE_MS) / 1000), limit: MAX_POSTS },
      ev => ev.kind === BUZZ_KIND && tagValues(ev as any, 't').includes(BUZZ_TAG),
      ev => {
        const post = fromEvent(ev as any, myPubkey);
        if (!post) return;
        updatePosts(prev => (prev.some(p => p.id === post.id) ? prev : [post, ...prev]));
      }
    );
    // Older clients still send ephemeral buzz_item mesh messages.
    window.addEventListener('meshBuzzItem', handleMeshItem);
    window.addEventListener('contactPolicyChanged', handlePolicyChange);
    return () => {
      stopListening();
      window.removeEventListener('meshBuzzItem', handleMeshItem);
      window.removeEventListener('contactPolicyChanged', handlePolicyChange);
    };
  }, []);

  const handleLike = (id: string) => {
    // Likes are a private bookmark on this device; they are not broadcast.
    const post = shoutouts.find(s => s.id === id);
    if (post && !post.isLiked && !post.isMine) xcEconomy.awardInteraction();
    updatePosts(prev => prev.map(s => (s.id === id ? { ...s, isLiked: !s.isLiked } : s)));
  };

  const handlePostBuzz = () => {
    const text = cleanText(newBuzzText, MAX_TEXT);
    if (!text) return;
    const tags: string[][] = [['t', BUZZ_TAG], ['category', newBuzzCat], ['handle', myHandle.replace(/^@/, '')]];
    const area = coarseGeohash();
    if (area) tags.push(['g', area]);
    const ev = signTemplate(BUZZ_KIND, text, tags);
    if (!ev) { toast('Identity not ready yet. Try again in a moment.'); return; }
    const createdAt = ev.created_at * 1000;
    const mine: Shoutout = {
      id: `${(myPubkey || 'local').slice(0, 16)}:${ev.id}`,
      snippet: text,
      category: newBuzzCat,
      createdAt,
      authorPubkey: myPubkey,
      user: { name: myName, handle: myHandle },
      isMine: true
    };
    updatePosts(prev => [mine, ...prev]);

    // Public, signed by this device's identity: Nostr relays + local mesh.
    void publishPublicEvent(ev);

    setNewBuzzText('');
    setShowPostModal(false);
    xcEconomy.awardBuzzPost();
  };

  const handleBlock = (post: Shoutout) => {
    if (!post.authorPubkey || post.isMine) return;
    if (!confirm(`Block ${post.user.handle}? Their posts and messages will be hidden.`)) return;
    contactPolicy.block(post.authorPubkey);
    updatePosts(prev => prev.filter(p => p.authorPubkey !== post.authorPubkey));
    setShowOptionsMenu(null);
    toast('Blocked');
  };

  const handleReport = (post: Shoutout) => {
    if (!post.authorPubkey || post.isMine) return;
    if (!confirm(`Report and block ${post.user.handle}?`)) return;
    const report = {
      pubkey: post.authorPubkey,
      handle: post.user.handle,
      reason: 'Reported Buzz post',
      reportedAt: Date.now(),
      messages: shoutouts
        .filter(p => p.authorPubkey === post.authorPubkey)
        .map(p => ({ id: p.id, text: p.snippet, timestamp: p.createdAt }))
    };
    contactPolicy.saveReport(report);
    // Hand the report to the user's mail app; nothing is sent automatically.
    try { window.open(contactPolicy.reportMailto(report), '_blank'); } catch { /* no mail handler */ }
    contactPolicy.block(post.authorPubkey);
    updatePosts(prev => prev.filter(p => p.authorPubkey !== post.authorPubkey));
    setShowOptionsMenu(null);
    toast('Reported and blocked');
  };

  const handleCopyId = (id: string) => {
    navigator.clipboard?.writeText(id).then(() => toast('ID copied'));
    setShowOptionsMenu(null);
  };

  const handleShareAction = (method: 'copy' | 'external') => {
    const buzz = shoutouts.find(s => s.id === showShareModal);
    if (!buzz) return;
    // Shared text keeps links defanged so they are not tappable outside the app.
    const shareText = `${defangLinks(buzz.snippet)} - via XitChat Buzz by ${buzz.user.handle}`;
    if (method === 'copy') {
      navigator.clipboard?.writeText(shareText).then(() => toast('Copied to clipboard'));
    } else if (navigator.share) {
      navigator.share({ title: 'XitChat Buzz', text: shareText }).catch(() => {});
    } else {
      navigator.clipboard?.writeText(shareText).then(() => toast('Copied to clipboard'));
    }
    setShowShareModal(null);
  };

  const filteredShoutouts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return shoutouts.filter(s => {
      const matchesCategory = currentFilter === 'ALL' || s.category === currentFilter;
      const matchesSearch = !q || s.snippet.toLowerCase().includes(q) || s.user.handle.toLowerCase().includes(q);
      return matchesCategory && matchesSearch;
    });
  }, [shoutouts, currentFilter, searchQuery]);

  return (
    <div className="flex-1 flex flex-col pt-0 p-4 sm:p-6 overflow-y-auto bg-black text-current no-scrollbar relative">
      {/* Toast notification */}
      {copyToast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[200] bg-[#00ff41] text-black text-[10px] font-bold uppercase tracking-widest px-4 py-2 shadow-[0_0_20px_#00ff41] animate-in fade-in slide-in-from-top-2">
          {copyToast}
        </div>
      )}
      {/* Sticky Header Group: Title + Filters */}
      <div className="sticky top-0 z-50 bg-black/95 backdrop-blur-md border-b border-current border-opacity-20 -mx-4 sm:-mx-6 px-4 sm:px-6 pt-6 pb-2 mb-4 shadow-lg">
        {/* Title Row */}
        <div className="flex justify-between items-start mb-4">
          <div className="flex items-center gap-3">
            {onBack && (
              <button onClick={onBack} className="terminal-btn px-2 py-0 h-7 text-[10px] uppercase">back</button>
            )}
            <div>
              <h2 className="text-base font-bold uppercase tracking-tighter glow-text">the_buzz.exe</h2>
              <p className="text-[8px] font-bold opacity-50 uppercase tracking-[0.2em] text-white/40">public posts: anyone can read them</p>
            </div>
          </div>
          <button
            onClick={() => setShowPostModal(true)}
            className="terminal-btn active px-2 py-1 flex items-center gap-1 text-[10px] shadow-[0_0_10px_currentColor]"
          >
            <i className="fa-solid fa-tower-broadcast"></i>
            <span className="uppercase tracking-widest font-bold">post</span>
          </button>
        </div>

        {/* Filter Row */}
        <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
          {['ALL', 'NEWS', 'GOSSIP', 'UPDATE'].map((cat) => (
            <button
              key={cat}
              onClick={() => setCurrentFilter(cat as FilterCategory)}
              className={`terminal-btn uppercase tracking-widest text-[8px] min-h-0 h-6 font-bold whitespace-nowrap px-3 transition-all flex-shrink-0 ${currentFilter === cat
                ? 'active scale-105 shadow-[0_0_15px_currentColor]'
                : 'opacity-40 hover:opacity-100 hover:bg-white/5'
                }`}
            >
              <i className={`fa-${cat === 'ALL' ? 'globe' : cat === 'NEWS' ? 'newspaper' : cat === 'GOSSIP' ? 'comments' : 'refresh'} mr-2`}></i>
              {cat}
              {currentFilter === cat && (
                <span className="ml-2 w-1.5 h-1.5 bg-current rounded-full animate-pulse"></span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Search Bar (Scrolls with content) */}
      <div className="mb-6 relative group shrink-0">
        <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none opacity-40 group-focus-within:opacity-100 transition-opacity">
          <i className="fa-solid fa-magnifying-glass text-xs"></i>
        </div>
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="search_mesh_signals..."
          className="w-full bg-[#050505] border border-current border-opacity-20 py-3 pl-10 pr-10 text-xs font-mono text-white focus:outline-none focus:border-opacity-100 focus:bg-white/[0.02] transition-all placeholder-white/20"
        />
        {searchQuery && (
          <button
            onClick={() => setSearchQuery('')}
            className="absolute inset-y-0 right-4 flex items-center opacity-40 hover:opacity-100 transition-opacity"
          >
            <i className="fa-solid fa-xmark text-xs"></i>
          </button>
        )}
      </div>

      <div className="max-w-2xl w-full mx-auto space-y-4 pb-20">
        {filteredShoutouts.length === 0 ? (
          <div className="py-20 flex flex-col items-center justify-center opacity-30 gap-4 text-center">
            <i className="fa-solid fa-tower-broadcast text-4xl mb-2 animate-pulse"></i>
            <p className="text-xs font-bold uppercase tracking-widest">{searchQuery || currentFilter !== 'ALL' ? 'no posts match' : 'No posts nearby yet — be the first'}</p>
            {searchQuery && <p className="text-[10px] opacity-40 mt-1">try a different frequency</p>}
            {!searchQuery && (
              <button
                onClick={() => setShowPostModal(true)}
                className="mt-4 terminal-btn active px-6 py-2 text-xs"
              >
                be the first to broadcast
              </button>
            )}
          </div>
        ) : (
          filteredShoutouts.map((shout) => (
            <div key={shout.id} className="border border-current border-opacity-20 p-4 sm:p-6 group hover:bg-white/[0.03] hover:border-white/40 transition-all cursor-pointer relative bg-[#050505]">
              <div className="flex justify-between items-start mb-4">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 border border-current border-opacity-30 overflow-hidden shrink-0">
                    <div className="w-full h-full bg-gray-700 flex items-center justify-center text-white text-xs">
                      {shout.user.name?.charAt(0)?.toUpperCase() || '?'}
                    </div>
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-base font-bold tracking-tight text-white">&lt;{shout.user.name}&gt;</h4>
                      <span className="text-[8px] opacity-40">{shout.user.handle}</span>
                      {!shout.isMine && !contactPolicy.isKnownContact(shout.authorPubkey) && (
                        <span className="text-[7px] font-black border px-1 uppercase tracking-tighter text-amber-400 border-amber-500/40">unknown sender</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-1">
                      <span className={`text-[7px] border px-1 font-black ${shout.category === 'AD' ? 'border-amber-500 text-amber-500 bg-amber-500/10' : 'border-current border-opacity-40 text-white/40'
                        }`}>
                        {shout.category}
                      </span>
                      <p className="text-[9px] font-bold opacity-30 uppercase text-white/30">{timeAgo(shout.createdAt)}</p>
                    </div>
                  </div>
                </div>
                <div className="relative">
                  <button
                    onClick={(e) => { e.stopPropagation(); setShowOptionsMenu(showOptionsMenu === shout.id ? null : shout.id); }}
                    className="opacity-30 hover:opacity-100 transition-colors p-2"
                  >
                    <i className="fa-solid fa-ellipsis-vertical"></i>
                  </button>
                  {showOptionsMenu === shout.id && (
                    <div className="absolute right-0 top-full mt-2 w-44 bg-black border border-current z-50 animate-in fade-in slide-in-from-top-2 shadow-2xl">
                      {!shout.isMine && (
                        <button
                          onClick={(e) => { e.stopPropagation(); handleReport(shout); }}
                          className="w-full p-3 text-[10px] font-bold uppercase tracking-widest text-left hover:bg-white/10 flex items-center gap-3 text-red-400 hover:text-red-300"
                        >
                          <i className="fa-solid fa-flag"></i> report
                        </button>
                      )}
                      {!shout.isMine && (
                        <button
                          onClick={(e) => { e.stopPropagation(); handleBlock(shout); }}
                          className="w-full p-3 text-[10px] font-bold uppercase tracking-widest text-left hover:bg-white/10 flex items-center gap-3 text-amber-400 hover:text-amber-300"
                        >
                          <i className="fa-solid fa-ban"></i> block
                        </button>
                      )}
                      <button
                        onClick={(e) => { e.stopPropagation(); handleCopyId(shout.id); }}
                        className="w-full p-3 text-[10px] font-bold uppercase tracking-widest text-left hover:bg-white/10 border-t border-current border-opacity-20 flex items-center gap-3"
                      >
                        <i className="fa-solid fa-link"></i> copy id
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="mb-6">
                <p className="text-sm leading-relaxed text-white/70 italic group-hover:text-white transition-colors">
                  &gt; {shout.isMine || contactPolicy.isKnownContact(shout.authorPubkey) ? shout.snippet : defangLinks(shout.snippet)}
                </p>
              </div>

              <div className="flex items-center gap-6 pt-4 border-t border-current border-opacity-10">
                <button
                  onClick={(e) => { e.stopPropagation(); handleLike(shout.id); }}
                  title="Save to your liked posts (only you see this)"
                  className={`flex items-center gap-2 text-[10px] font-bold transition-all ${shout.isLiked ? 'text-red-500 glow-text scale-110' : 'opacity-40 hover:opacity-100 text-white/60'
                    }`}
                >
                  <i className={`fa-${shout.isLiked ? 'solid' : 'regular'} fa-heart`}></i>
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); setShowShareModal(shout.id); }}
                  className="flex items-center gap-2 text-[9px] font-bold opacity-40 hover:opacity-100 text-white/60 ml-auto uppercase tracking-widest hover:text-[#00ff41]"
                >
                  <i className="fa-solid fa-share-nodes"></i>
                  <span>share</span>
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Floating Action Button - Responsive Positioning */}
      <button
        onClick={() => setShowPostModal(true)}
        className="fixed bottom-20 right-4 w-12 h-12 bg-current border-2 border-black rounded-full flex items-center justify-center shadow-[0_0_30px_currentColor] animate-pulse z-50 hover:scale-110 transition-transform md:bottom-24 md:right-6"
      >
        <i className="fa-solid fa-plus text-white text-lg"></i>
      </button>

      {showPostModal && (
        <div className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-sm flex items-center justify-center p-6 animate-in fade-in">
          <div className="max-w-md w-full border-2 border-current bg-[#050505] p-8 shadow-[0_0_50px_currentColor]">
            <div className="flex justify-between items-center mb-6">
              <h3 className="text-xl font-bold uppercase tracking-widest glow-text">broadcast_signal</h3>
              <button onClick={() => setShowPostModal(false)} className="text-xl font-bold hover:text-white transition-colors">X</button>
            </div>

            <div className="space-y-6">
              <div>
                <p className="text-[10px] font-bold opacity-30 uppercase tracking-widest mb-2">signal_category</p>
                <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
                  {['NEWS', 'GOSSIP', 'UPDATE'].map(c => (
                    <button
                      key={c}
                      onClick={() => setNewBuzzCat(c as PostCategory)}
                      className={`terminal-btn px-4 h-8 text-[9px] font-bold uppercase tracking-widest ${newBuzzCat === c ? 'active' : 'opacity-40'}`}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-[10px] font-bold opacity-30 uppercase tracking-widest mb-2">signal_data</p>
                <textarea
                  value={newBuzzText}
                  onChange={(e) => setNewBuzzText(e.target.value)}
                  className="w-full bg-black border border-current border-opacity-30 p-4 text-xs font-mono text-white focus:outline-none focus:border-opacity-100 min-h-[120px]"
                  placeholder="Public post: anyone on XitChat can read it."
                  maxLength={1000}
                ></textarea>
              </div>

              <button
                onClick={handlePostBuzz}
                disabled={!newBuzzText.trim()}
                className="terminal-btn active w-full py-4 uppercase font-bold text-xs tracking-[0.3em] shadow-lg disabled:opacity-20"
              >
                transmit_signal
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Share Modal */}
      {showShareModal && (
        <div className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-sm flex items-center justify-center p-6 animate-in fade-in">
          <div className="max-w-md w-full border-2 border-current bg-[#050505] p-8 shadow-[0_0_50px_currentColor]">
            <div className="flex justify-between items-center mb-6">
              <h3 className="text-xl font-bold uppercase tracking-widest glow-text">share_signal</h3>
              <button onClick={() => setShowShareModal(null)} className="text-xl font-bold hover:text-white transition-colors">X</button>
            </div>

            <div className="space-y-4">
              <div className="p-4 border border-current border-opacity-20 bg-black">
                <p className="text-xs font-mono text-white/80 leading-relaxed italic">
                  {defangLinks(shoutouts.find(s => s.id === showShareModal)?.snippet || '')}
                </p>
                <p className="text-[8px] opacity-40 mt-2">
                  — {shoutouts.find(s => s.id === showShareModal)?.user.handle}
                </p>
              </div>

              <div className="space-y-2">
                <button
                  onClick={() => handleShareAction('copy')}
                  className="w-full p-3 border border-current border-opacity-20 text-left hover:bg-white/5 transition-colors flex items-center gap-3"
                >
                  <i className="fa-solid fa-copy"></i>
                  <span className="text-sm font-bold">copy to clipboard</span>
                </button>
                <button
                  onClick={() => handleShareAction('external')}
                  className="w-full p-3 border border-current border-opacity-20 text-left hover:bg-white/5 transition-colors flex items-center gap-3"
                >
                  <i className="fa-solid fa-external-link-alt"></i>
                  <span className="text-sm font-bold">share externally</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BuzzView;


