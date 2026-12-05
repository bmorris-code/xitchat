// Geohash utilities — the ONE implementation used across XitChat
// (radar presence, geohash rooms, local-area channels).
//
// Standard base32 geohash (https://en.wikipedia.org/wiki/Geohash).
// Precision guide (cell size, roughly):
//   1 ≈ 5000 km · 2 ≈ 1250 km · 3 ≈ 156 km · 4 ≈ 39 km · 5 ≈ 4.9 km · 6 ≈ 1.2 km · 7 ≈ 153 m

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;

/** Max precision ever published for presence: ~5 km cells, never a street address. */
export const PRESENCE_PRECISION = 5;

export function encodeGeohash(lat: number, lng: number, precision = 7): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  const p = Math.max(1, Math.min(12, Math.floor(precision)));
  let latMin = -90, latMax = 90, lngMin = -180, lngMax = 180;
  let hash = '';
  let bit = 0, ch = 0, even = true;
  while (hash.length < p) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) { ch = (ch << 1) | 1; lngMin = mid; } else { ch = ch << 1; lngMax = mid; }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) { ch = (ch << 1) | 1; latMin = mid; } else { ch = ch << 1; latMax = mid; }
    }
    even = !even;
    if (++bit === 5) { hash += BASE32[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

/** Bounding box and centre of a geohash cell. */
export function decodeGeohash(hash: string): { lat: number; lng: number; latErr: number; lngErr: number } | null {
  const h = String(hash || '').toLowerCase();
  if (!isGeohash(h)) return null;
  let latMin = -90, latMax = 90, lngMin = -180, lngMax = 180, even = true;
  for (const c of h) {
    const v = BASE32.indexOf(c);
    for (let i = 4; i >= 0; i--) {
      const b = (v >> i) & 1;
      if (even) { const m = (lngMin + lngMax) / 2; if (b) lngMin = m; else lngMax = m; }
      else { const m = (latMin + latMax) / 2; if (b) latMin = m; else latMax = m; }
      even = !even;
    }
  }
  return { lat: (latMin + latMax) / 2, lng: (lngMin + lngMax) / 2, latErr: (latMax - latMin) / 2, lngErr: (lngMax - lngMin) / 2 };
}

export function isGeohash(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 12 && BASE32_RE.test(value);
}

/** Trim to at most `precision` chars (coarsen); returns '' for invalid input. */
export function coarsen(hash: unknown, precision = PRESENCE_PRECISION): string {
  if (typeof hash !== 'string') return '';
  const h = hash.toLowerCase().slice(0, precision);
  return isGeohash(h) ? h : '';
}

/** Prefixes of a geohash from `min` to `max` length (for 'g' tag search). */
export function geohashPrefixes(hash: string, min = 2, max = PRESENCE_PRECISION): string[] {
  const h = coarsen(hash, max);
  const out: string[] = [];
  for (let i = Math.max(1, min); i <= h.length; i++) out.push(h.slice(0, i));
  return out;
}

export function sharedPrefixLength(a: string, b: string): number {
  const n = Math.min(a?.length || 0, b?.length || 0);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Approximate great-circle distance (km) between two geohash cell centres. */
export function approxDistanceKm(a: string, b: string): number | null {
  const da = decodeGeohash(a), db = decodeGeohash(b);
  if (!da || !db) return null;
  const R = 6371, toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(db.lat - da.lat), dLng = toRad(db.lng - da.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(da.lat)) * Math.cos(toRad(db.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Human distance bucket from two coarse geohashes, e.g. "≈5 km", "≈40 km", "same region". */
export function distanceBucket(mine: string, theirs: string): string {
  if (!isGeohash(mine) || !isGeohash(theirs)) return 'unknown area';
  const shared = sharedPrefixLength(mine, theirs);
  if (shared >= 5) return 'within ~5 km';
  const km = approxDistanceKm(mine, theirs);
  if (km === null) return 'unknown area';
  if (km < 10) return '< 10 km';
  if (km < 50) return `~${Math.round(km / 5) * 5} km`;
  if (km < 500) return `~${Math.round(km / 10) * 10} km`;
  return `~${Math.round(km / 100) * 100} km`;
}
