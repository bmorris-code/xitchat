// Small helpers for the few places that build DOM outside React.
// Never interpolate untrusted strings into innerHTML: use these instead.

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only allow image sources we generate or trust (data:image, blob:, https:, same-origin paths). */
export function safeImageSrc(src: unknown): string | null {
  if (typeof src !== 'string') return null;
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(src)) return src;
  if (/^(blob:|https:\/\/)/.test(src)) return src;
  if (/^\/[^/]/.test(src)) return src;
  return null;
}

/** Full-screen image preview built with createElement/textContent (no innerHTML). */
export function openImagePreview(src: unknown, caption?: string, subtitle?: string, zIndexClass = 'z-50'): void {
  const safeSrc = safeImageSrc(src);
  if (!safeSrc) return;

  const modal = document.createElement('div');
  modal.className = `fixed inset-0 ${zIndexClass} bg-black bg-opacity-95 flex items-center justify-center p-4 cursor-pointer`;

  const wrap = document.createElement('div');
  wrap.className = 'relative max-w-4xl max-h-full';

  const img = document.createElement('img');
  img.src = safeSrc;
  img.className = 'max-w-full max-h-full rounded';
  img.alt = caption || 'Shared image';
  wrap.appendChild(img);

  if (caption || subtitle) {
    const info = document.createElement('div');
    info.className = 'absolute bottom-0 left-0 right-0 bg-black/80 p-4 rounded-b';
    if (caption) {
      const h = document.createElement('h3');
      h.className = 'text-white font-bold';
      h.textContent = caption;
      info.appendChild(h);
    }
    if (subtitle) {
      const p = document.createElement('p');
      p.className = 'text-white/60 text-sm';
      p.textContent = subtitle;
      info.appendChild(p);
    }
    wrap.appendChild(info);
  }

  const close = document.createElement('button');
  close.className = 'absolute top-4 right-4 bg-red-500 text-white px-3 py-1 rounded';
  close.textContent = 'Close';
  close.onclick = () => modal.remove();
  wrap.appendChild(close);

  modal.appendChild(wrap);
  modal.onclick = e => { if (e.target === modal) modal.remove(); };
  document.body.appendChild(modal);
}
