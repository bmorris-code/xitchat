// Local QR code generation: invite links never leave the device.
// Uses the vendored MIT qrcode-generator (services/vendor/qrcode.mjs, Kazuhiko Arase).

// @ts-ignore — plain JS module without bundled types
import qrcode from './vendor/qrcode.mjs';

/** Returns a data: URL (GIF) of a QR code for `text`, roughly `size` px wide. */
export function qrDataUrl(text: string, size = 280, margin = 2): string {
  const qr = qrcode(0, 'M'); // 0 = smallest version that fits
  qr.addData(String(text), 'Byte');
  qr.make();
  const modules = qr.getModuleCount() + margin * 2;
  const cell = Math.max(2, Math.floor(size / modules));
  return qr.createDataURL(cell, margin * cell);
}
