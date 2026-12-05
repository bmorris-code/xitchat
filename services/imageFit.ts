// Shrinks a data-URL image so it fits a size budget (in characters).
//
// Private messages travel as one signed, encrypted frame with a hard 64 KB
// limit shared by Bluetooth, Wi-Fi Direct and every parser. Gift-wrapping
// roughly doubles the payload, so an image has to be small before it is sent.

const RASTER_DATA_URL = /^data:image\/(png|jpe?g|gif|webp);base64,/;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image could not be decoded'));
    img.src = src;
  });
}

/**
 * Returns a JPEG data URL no longer than `maxChars`, or null if the image
 * cannot be made that small (or this is not a browser environment).
 * Animated GIFs become a still frame.
 */
export async function fitImageDataUrl(dataUrl: string, maxChars: number): Promise<string | null> {
  if (dataUrl.length <= maxChars) return dataUrl;
  if (!RASTER_DATA_URL.test(dataUrl) || typeof document === 'undefined' || maxChars < 2000) return null;

  let img: HTMLImageElement;
  try {
    img = await loadImage(dataUrl);
  } catch {
    return null;
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (!width || !height) return null;

  // First guess from the size ratio, then step down until it fits.
  const firstScale = Math.min(1, Math.sqrt(maxChars / dataUrl.length) * 1.2, 1024 / Math.max(width, height));
  width = Math.max(1, Math.round(width * firstScale));
  height = Math.max(1, Math.round(height * firstScale));

  const qualities = [0.8, 0.65, 0.5, 0.4];
  for (let round = 0; round < 6; round++) {
    canvas.width = width;
    canvas.height = height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const q of qualities) {
      const out = canvas.toDataURL('image/jpeg', q);
      if (out.length <= maxChars) return out;
    }
    width = Math.max(1, Math.round(width * 0.75));
    height = Math.max(1, Math.round(height * 0.75));
    if (width < 32 || height < 32) break;
  }
  return null;
}
