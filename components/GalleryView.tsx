import React, { useState, useEffect, useRef } from 'react';
import { galleryService, MAX_CAPTION, type GalleryItem } from '../services/galleryService';

interface GalleryViewProps {
  onBack?: () => void;
}

const formatTimestamp = (timestamp: number) => {
  const diff = Date.now() - timestamp;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  if (diff < 604800000) return `${Math.floor(diff / 86400000)}d ago`;
  return new Date(timestamp).toLocaleDateString();
};

const GalleryView: React.FC<GalleryViewProps> = ({ onBack }) => {
  const [images, setImages] = useState<GalleryItem[]>([]);
  const [likes, setLikes] = useState<Set<string>>(() => galleryService.getLikes());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [uploadModal, setUploadModal] = useState(false);
  const [caption, setCaption] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => galleryService.subscribe(setImages), []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const selectedImage = images.find(i => i.id === selectedId) || null;

  const resetUpload = () => {
    setUploadModal(false);
    setCaption('');
    setSelectedFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    if (file.size > 15 * 1024 * 1024) {
      setNotice({ text: 'That file is over 15 MB. Pick a smaller picture.', tone: 'warn' });
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      setSelectedFile(e.target?.result as string);
      setUploadModal(true);
    };
    reader.readAsDataURL(file);
  };

  const handleUpload = async () => {
    if (!caption.trim() || !selectedFile) return;
    setIsUploading(true);
    try {
      const result = await galleryService.share(selectedFile, caption);
      setNotice({
        text: result.nostr
          ? `Shared publicly${result.mesh ? ' (internet + nearby)' : ' (internet)'}.`
          : 'Shared with nearby devices only (no relay reachable).',
        tone: 'ok'
      });
      resetUpload();
    } catch (err: any) {
      setNotice({ text: err?.message || 'Could not share this image.', tone: 'warn' });
    } finally {
      setIsUploading(false);
    }
  };

  const handleSave = (image: GalleryItem) => {
    const link = document.createElement('a');
    link.href = image.url; // validated raster data URL
    link.download = `xitchat_${image.id.slice(0, 12)}.jpg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleDelete = async (image: GalleryItem) => {
    if (!confirm(image.mine && !image.localOnly ? 'Delete your post? Relays will be asked to remove it too.' : 'Remove this image from your gallery?')) return;
    await galleryService.remove(image.id);
    setSelectedId(null);
  };

  const handleBlock = (image: GalleryItem) => {
    if (!confirm('Block this person? You will not see their posts or messages again.')) return;
    galleryService.blockAuthor(image.pubkey);
    setSelectedId(null);
    setNotice({ text: 'Blocked.', tone: 'ok' });
  };

  const handleReport = (image: GalleryItem) => {
    if (!confirm('Report this post and block the person who shared it?')) return;
    const mailto = galleryService.report(image);
    setSelectedId(null);
    if (mailto) {
      try { window.open(mailto, '_blank'); } catch { /* no mail app */ }
    }
    setNotice({ text: 'Reported and blocked. Send the drafted email to the safety team.', tone: 'ok' });
  };

  const noticeBar = notice && (
    <div className={`mx-4 mt-3 px-3 py-2 text-[11px] border ${notice.tone === 'ok' ? 'border-[#00ff41]/40 text-[#00ff41] bg-[#00ff41]/5' : 'border-amber-500/40 text-amber-300 bg-amber-500/5'}`}>
      {notice.text}
    </div>
  );

  // --- IMAGE VIEWER ---
  if (selectedImage) {
    const liked = likes.has(selectedImage.id);
    return (
      <div className="flex-1 flex flex-col bg-black text-current font-mono">
        <div className="flex justify-between items-center p-4 border-b border-current border-opacity-20">
          <div className="flex items-center gap-4">
            <button onClick={() => setSelectedId(null)} className="terminal-btn px-2 py-0 h-8 text-[10px] uppercase">back_to_grid</button>
            <div>
              <h2 className="text-xl font-bold">IMAGE_VIEWER</h2>
              <p className="text-xs opacity-60">{selectedImage.localOnly ? 'Saved on this device only' : 'Public post'}</p>
            </div>
          </div>
          {selectedImage.mine ? (
            <button onClick={() => handleDelete(selectedImage)} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase text-red-400">delete</button>
          ) : (
            <div className="flex gap-2">
              <button onClick={() => handleBlock(selectedImage)} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase text-red-400">block</button>
              <button onClick={() => handleReport(selectedImage)} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase text-red-400">report</button>
            </div>
          )}
        </div>
        {noticeBar}

        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-4xl w-full">
            <div className="mb-4">
              <img src={selectedImage.url} alt={selectedImage.caption} className="w-full h-auto max-h-[60vh] object-contain border border-current border-opacity-30" />
            </div>
            <div className="text-center space-y-4">
              <h3 className="text-lg font-bold break-words">{selectedImage.caption}</h3>
              <div className="flex flex-wrap justify-center items-center gap-x-6 gap-y-1 text-xs opacity-60">
                <span>by {galleryService.authorLabel(selectedImage)}</span>
                <span>{formatTimestamp(selectedImage.timestamp)}</span>
                {galleryService.isNearby(selectedImage) && <span>nearby</span>}
                {selectedImage.via === 'mesh' && <span>via local mesh</span>}
              </div>
              <div className="flex justify-center gap-4">
                <button onClick={() => setLikes(galleryService.toggleLike(selectedImage.id))} className={`terminal-btn px-4 py-2 text-sm ${liked ? 'text-red-400' : ''}`}>
                  {liked ? 'liked' : 'like'}
                </button>
                <button onClick={() => handleSave(selectedImage)} className="terminal-btn px-4 py-2 text-sm">save</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // --- GRID ---
  return (
    <div className="flex-1 flex flex-col bg-black text-current font-mono">
      <div className="flex justify-between items-center p-4 border-b border-current border-opacity-20">
        <div className="flex items-center gap-4">
          <button onClick={onBack} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase">back_to_hub</button>
          <div>
            <h2 className="text-lg font-bold">pics_gallery.exe</h2>
            <p className="text-xs opacity-60">Public posts from nearby and around the world</p>
          </div>
        </div>
        <button onClick={() => fileInputRef.current?.click()} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase">share</button>
        <input ref={fileInputRef} type="file" accept="image/*" onChange={handleFileSelect} className="hidden" />
      </div>
      {noticeBar}

      <div className="flex-1 overflow-y-auto p-4">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {images.map((image) => (
            <div
              key={image.id}
              onClick={() => setSelectedId(image.id)}
              className="aspect-square border border-current border-opacity-30 overflow-hidden cursor-pointer group hover:border-opacity-100 transition-all relative"
            >
              <img src={image.url} alt={image.caption} loading="lazy" className="w-full h-full object-cover opacity-70 group-hover:opacity-100 transition-all" />
              {galleryService.isNearby(image) && (
                <span className="absolute top-1 left-1 text-[8px] uppercase bg-black/80 px-1 text-[#00ff41]">nearby</span>
              )}
              {image.localOnly && (
                <span className="absolute top-1 right-1 text-[8px] uppercase bg-black/80 px-1 text-amber-300">not shared</span>
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-black/80 to-transparent opacity-0 group-hover:opacity-100 transition-all">
                <div className="absolute bottom-0 left-0 right-0 p-2">
                  <p className="text-xs text-white truncate">{image.caption}</p>
                  <div className="flex justify-between items-center text-xs text-white/60">
                    <span className="truncate">{galleryService.authorLabel(image)}</span>
                    <span>{formatTimestamp(image.timestamp)}</span>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {images.length === 0 && (
          <div className="flex-1 flex items-center justify-center py-16">
            <div className="text-center">
              <h3 className="text-xl font-bold mb-2">No images yet</h3>
              <p className="text-sm opacity-60 mb-4">Posts shared by people nearby and around the world appear here.</p>
              <button onClick={() => fileInputRef.current?.click()} className="terminal-btn active px-4 py-2">share_first_image</button>
            </div>
          </div>
        )}
      </div>

      {uploadModal && (
        <div className="fixed inset-0 z-50 bg-black/95 flex items-center justify-center p-6">
          <div className="max-w-md w-full border-2 border-current bg-[#050505] p-6">
            <h3 className="text-lg font-bold mb-2">SHARE_PUBLICLY</h3>
            <p className="text-[11px] text-amber-300/80 mb-4">Anyone on XitChat can see this post. The picture is shrunk before sharing.</p>
            {selectedFile && (
              <div className="mb-4 border border-current border-opacity-30 p-2">
                <img src={selectedFile} alt="Upload preview" className="w-full h-48 object-cover" />
              </div>
            )}
            <div className="mb-4">
              <label className="block text-xs opacity-60 mb-2">CAPTION</label>
              <textarea
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                placeholder="Enter image caption..."
                className="w-full bg-black border border-current border-opacity-30 p-2 text-sm font-mono resize-none"
                rows={3}
                maxLength={MAX_CAPTION}
              />
              <div className="text-xs opacity-40 mt-1">{caption.length}/{MAX_CAPTION}</div>
            </div>
            <div className="flex gap-2">
              <button onClick={handleUpload} disabled={!caption.trim() || !selectedFile || isUploading} className="terminal-btn active flex-1 py-2 disabled:opacity-50">
                {isUploading ? 'sharing...' : 'share'}
              </button>
              <button onClick={resetUpload} className="terminal-btn flex-1 py-2">cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default GalleryView;
