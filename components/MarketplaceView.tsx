
import React, { useState, useEffect } from 'react';
import { realMarketplaceService, type MarketplaceListing } from '../services/realMarketplaceService';
import { contactPolicy, defangLinks } from '../services/contactPolicy';

type Filter = 'ALL' | 'HAVE' | 'WANT' | 'SERVICE' | 'EVENT';

interface MarketplaceViewProps {
  onBack: () => void;
  /** Open a private chat with the seller, keyed by their identity key. */
  onContact: (pubkey: string, label: string) => void;
}

const MarketplaceView: React.FC<MarketplaceViewProps> = ({ onBack, onContact }) => {
  const [filter, setFilter] = useState<Filter>('ALL');
  const [showPostModal, setShowPostModal] = useState(false);
  const [listings, setListings] = useState<MarketplaceListing[]>(() => realMarketplaceService.getListings('ALL'));
  const [draftTitle, setDraftTitle] = useState('');
  const [draftCategory, setDraftCategory] = useState<'HAVE' | 'WANT' | 'SERVICE' | 'EVENT'>('HAVE');
  const [draftPrice, setDraftPrice] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [isPublishing, setIsPublishing] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);

  // Live listings from Nostr relays and the local mesh.
  useEffect(() => {
    const refresh = () => setListings(realMarketplaceService.getListings(filter));
    refresh();
    const unsubs = ['listingAdded', 'listingUpdated', 'listingRemoved', 'listingReceived', 'listingsReset']
      .map(evt => realMarketplaceService.subscribe(evt, refresh));
    return () => unsubs.forEach(u => u());
  }, [filter]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const resetDraft = () => {
    setDraftTitle('');
    setDraftCategory('HAVE');
    setDraftPrice('');
    setDraftDescription('');
  };

  const handlePublishListing = async () => {
    if (!draftTitle.trim() || !draftDescription.trim()) return;
    setIsPublishing(true);
    try {
      const res = await realMarketplaceService.addListing({
        title: draftTitle,
        price: draftPrice || 'Negotiable',
        category: draftCategory,
        description: draftDescription
      });
      setNotice({ text: res.nostr ? `Posted publicly${res.mesh ? ' (internet + nearby)' : ' (internet)'}.` : 'Posted to nearby devices (no relay reachable).', tone: 'ok' });
      setShowPostModal(false);
      resetDraft();
    } catch (err: any) {
      setNotice({ text: err?.message || 'Could not post this listing.', tone: 'warn' });
      setShowPostModal(false);
    } finally {
      setIsPublishing(false);
    }
  };

  const handleTakeDown = async (item: MarketplaceListing) => {
    if (!confirm('Take this listing down? It is marked sold everywhere.')) return;
    await realMarketplaceService.removeListing(item.id);
    setNotice({ text: 'Listing taken down.', tone: 'ok' });
  };

  const handleBlock = (item: MarketplaceListing) => {
    if (!confirm('Block this seller? You will not see their listings or messages again.')) return;
    realMarketplaceService.blockSeller(item.pubkey);
    setNotice({ text: 'Seller blocked.', tone: 'ok' });
  };

  const handleReport = (item: MarketplaceListing) => {
    if (!confirm('Report this listing and block the seller?')) return;
    const mailto = realMarketplaceService.reportListing(item.id);
    if (mailto) { try { window.open(mailto, '_blank'); } catch { /* no mail app */ } }
    setNotice({ text: 'Reported and blocked. Send the drafted email to the safety team.', tone: 'ok' });
  };

  return (
    <div className="flex-1 p-4 sm:p-6 overflow-y-auto bg-black text-current font-mono no-scrollbar">
      <div className="flex items-center gap-4 mb-8">
        <button onClick={onBack} className="terminal-btn px-2 py-0 h-8 text-[10px] uppercase">back_to_hub</button>
      </div>

      <div className="flex justify-between items-center mb-8 border-b border-current pb-4">
        <div>
          <h2 className="text-lg font-bold uppercase tracking-tighter glow-text">local_trade.bbs</h2>
          <p className="text-[10px] font-bold opacity-50 uppercase tracking-widest text-white/30">public board · nearby first · no payments in app</p>
        </div>
        <button onClick={() => setShowPostModal(true)} className="terminal-btn active px-2 py-1 text-[8px] uppercase font-bold">+ New_Broadcast</button>
      </div>

      {notice && (
        <div className={`mb-6 px-3 py-2 text-[11px] border ${notice.tone === 'ok' ? 'border-[#00ff41]/40 text-[#00ff41] bg-[#00ff41]/5' : 'border-amber-500/40 text-amber-300 bg-amber-500/5'}`}>
          {notice.text}
        </div>
      )}

      <div className="flex gap-2 mb-8 overflow-x-auto pb-2 no-scrollbar">
        {['ALL', 'HAVE', 'WANT', 'SERVICE', 'EVENT'].map(cat => (
          <button
            key={cat}
            onClick={() => setFilter(cat as Filter)}
            className={`terminal-btn px-4 h-8 text-[9px] uppercase tracking-widest transition-all ${filter === cat ? 'active' : 'opacity-40 hover:opacity-100'}`}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="space-y-4">
        {listings.map(item => (
          <div key={item.id} className="border border-current border-opacity-10 bg-[#050505] p-5 group hover:border-white/40 transition-all flex flex-col gap-3 relative">
            {(item.mine || realMarketplaceService.isNearby(item)) && (
              <div className="absolute top-0 right-0 px-3 py-1 bg-white text-black text-[8px] font-black uppercase tracking-widest">
                {item.mine ? (item.unpublished ? 'yours · not sent yet' : 'yours') : 'nearby'}
              </div>
            )}

            <div className="flex justify-between items-start">
              <div>
                <span className={`text-[8px] font-bold px-2 py-0.5 border ${item.category === 'HAVE' ? 'border-green-500 text-green-500' :
                  item.category === 'WANT' ? 'border-amber-500 text-amber-500' :
                    item.category === 'EVENT' ? 'border-white text-white' : 'border-cyan-500 text-cyan-500'
                  }`}>
                  {item.category}
                </span>
                <h3 className="text-lg font-bold uppercase mt-2 text-white group-hover:glow-text transition-all">{item.title}</h3>
                <p className="text-[10px] opacity-40 uppercase tracking-widest mt-1">by: {item.senderHandle} {item.location ? `| area: ${item.location}` : ''} {item.via === 'mesh' ? '| via local mesh' : ''}</p>
              </div>
              <div className="text-right">
                <p className="text-lg font-black glow-text text-white">{item.price}</p>
                <p className="text-[8px] opacity-30 uppercase mt-1">asking</p>
              </div>
            </div>
            <p className="text-xs opacity-60 leading-relaxed text-white/70 italic break-words">
              &gt; {item.mine || contactPolicy.isKnownContact(item.pubkey) ? item.description : defangLinks(item.description)}
            </p>
            <div className="flex gap-2 mt-2">
              {item.mine ? (
                <button
                  onClick={() => handleTakeDown(item)}
                  className="terminal-btn flex-1 py-1 text-[10px] uppercase font-bold text-red-400"
                >
                  take_down
                </button>
              ) : (
                <>
                  <button
                    onClick={() => onContact(item.pubkey, item.senderHandle)}
                    className="terminal-btn active flex-1 py-1 text-[10px] uppercase font-bold shadow-lg"
                  >
                    {item.category === 'EVENT' ? 'ask_about_event' : 'contact_seller'}
                  </button>
                  <button onClick={() => handleBlock(item)} className="terminal-btn px-3 py-1 text-[10px] uppercase font-bold opacity-60 hover:opacity-100">block</button>
                  <button onClick={() => handleReport(item)} className="terminal-btn px-3 py-1 text-[10px] uppercase font-bold opacity-60 hover:opacity-100 text-red-400">report</button>
                </>
              )}
            </div>
          </div>
        ))}
        {listings.length === 0 && (
          <p className="text-[11px] opacity-50 text-center py-12">No listings yet. Posts from people nearby and around the world show up here.</p>
        )}
      </div>

      {showPostModal && (
        <div className="fixed inset-0 z-[100] bg-black/95 flex items-center justify-center p-6 animate-in fade-in">
          <div className="max-w-md w-full border-2 border-current bg-[#050505] p-8 shadow-[0_0_50px_currentColor]">
            <h3 className="text-xl font-bold uppercase tracking-widest mb-2 glow-text text-center">broadcast_init.exe</h3>
            <p className="text-[11px] text-amber-300/80 mb-6 text-center">Public: anyone on XitChat can see this listing. Never share bank details here; meet in safe public places.</p>
            <div className="space-y-4">
              <input
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                className="w-full bg-black border border-current p-3 text-xs text-white placeholder-white/20"
                maxLength={120}
                placeholder="broadcast_title"
              />
              <select
                value={draftCategory}
                onChange={(e) => setDraftCategory(e.target.value as 'HAVE' | 'WANT' | 'SERVICE' | 'EVENT')}
                className="w-full bg-black border border-current p-3 text-xs text-white"
              >
                <option value="HAVE">HAVE (Trade Something)</option>
                <option value="WANT">WANT (Looking For)</option>
                <option value="SERVICE">SERVICE (Offer Help)</option>
                <option value="EVENT">EVENT (Local Meetup)</option>
              </select>
              <input
                value={draftPrice}
                onChange={(e) => setDraftPrice(e.target.value)}
                className="w-full bg-black border border-current p-3 text-xs text-white placeholder-white/20"
                maxLength={40}
                placeholder="price, e.g. R250 or 50 XC"
              />
              <textarea
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
                className="w-full bg-black border border-current p-3 text-xs text-white min-h-[100px] placeholder-white/20"
                maxLength={2000}
                placeholder="detailed_listing_data..."
              ></textarea>
              <div className="grid grid-cols-2 gap-4">
                <button
                  onClick={() => {
                    setShowPostModal(false);
                    resetDraft();
                  }}
                  className="terminal-btn py-3 uppercase text-[10px]"
                >
                  abort
                </button>
                <button
                  onClick={handlePublishListing}
                  disabled={isPublishing || !draftTitle.trim() || !draftDescription.trim()}
                  className="terminal-btn active py-3 uppercase text-[10px] disabled:opacity-40"
                >
                  {isPublishing ? 'publishing...' : 'push_to_bbs'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default MarketplaceView;
