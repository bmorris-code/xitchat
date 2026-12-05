// Identity service — the ONE identity for XitChat is a Nostr (secp256k1/BIP-340)
// keypair. The same key signs every mesh event, receives NIP-17 private
// messages, and backs the safety number shown on the verify-peer screen.
//
// Storage: the 32-byte secret key is encrypted at rest with the device's
// non-extractable AES-GCM master key (IndexedDB, see secure-key-store.ts) and
// the ciphertext is kept in localStorage. Older builds stored the key under
// `xitchat_nostr_key`, either as plaintext or in the `{"_sv":1,…}` encrypted
// form; both are migrated (same npub), and the old copy is removed only after
// the new encrypted copy has been written AND read back successfully.
//
// Stored key material is never overwritten or deleted on a failure. If secure
// storage is unavailable, or a stored identity cannot be decrypted, the app
// runs with a session-only key (isEphemeral() === true), leaves every stored
// record untouched, and raises an `identityWarning` window event.

import * as nostrTools from 'nostr-tools';
import { getOrCreateDeviceMasterKey } from './secure-key-store';
import { localStorageService } from './localStorageService';

const ENCRYPTED_KEY_STORAGE = 'xitchat_identity_v2';
const LEGACY_NOSTR_KEY = 'xitchat_nostr_key';               // localStorageService prefix + 'nostr_key'
const LEGACY_IDENTITY_KEY = 'xitchat_identity_secp256k1_sk_hex_v1';
const LEGACY_RSA_KEYPAIR = 'xitchat_rsa_keypair_me';

export type IdentityPublicKey = string; // 64 hex chars, x-only (BIP-340 / Nostr)

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) throw new Error('Invalid hex');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach(b => { s += String.fromCharCode(b); });
  return btoa(s);
}

function fromB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isHexKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

/** Old builds: plaintext hex (quoted or not) or the {"_sv":1,…} encrypted form. */
async function readLegacyHexKey(): Promise<string | null> {
  try {
    const raw = localStorage.getItem(LEGACY_NOSTR_KEY);
    if (!raw) return null;
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* stored unquoted */ }
    if (isHexKey(value)) return value.toLowerCase();
    if (raw.startsWith('{"_sv":1,')) {
      // Decrypts through the same path the old build used to write it.
      const decrypted = await localStorageService.retrieveData('nostr_key');
      if (isHexKey(decrypted)) return decrypted.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

async function encryptKey(masterKey: CryptoKey, sk: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, masterKey, new Uint8Array(sk) as BufferSource));
  return JSON.stringify({ iv: toB64(iv), ct: toB64(ct) });
}

async function decryptKey(masterKey: CryptoKey, stored: string): Promise<Uint8Array | null> {
  const { iv, ct } = JSON.parse(stored);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) as BufferSource }, masterKey, fromB64(ct) as BufferSource);
  const bytes = new Uint8Array(plain);
  return bytes.length === 32 ? bytes : null;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Serialises identity set-up across tabs when the browser supports it. */
async function withIdentityLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (typeof navigator !== 'undefined' ? (navigator as any).locks : undefined);
  if (locks?.request) return locks.request('xitchat-identity', fn);
  return fn();
}

class IdentityService {
  private secretKey: Uint8Array | null = null;
  private publicKey: string | null = null;
  private initPromise: Promise<void> | null = null;
  private ephemeral = false;
  private loadError: string | null = null;

  /** Loads (or creates) the identity. Safe to call many times. */
  init(): Promise<void> {
    if (this.secretKey) return Promise.resolve();
    if (!this.initPromise) {
      this.initPromise = this.load().catch(err => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private load(): Promise<void> {
    return withIdentityLock(() => this.loadLocked());
  }

  private async loadLocked(): Promise<void> {
    let masterKey: CryptoKey | null = null;
    try {
      masterKey = await getOrCreateDeviceMasterKey();
    } catch (e) {
      console.warn('[identity] secure storage unavailable', e);
    }

    const stored = localStorage.getItem(ENCRYPTED_KEY_STORAGE);

    // 1. Encrypted identity from a previous run (the normal case).
    if (stored) {
      let sk: Uint8Array | null = null;
      if (masterKey) {
        try { sk = await decryptKey(masterKey, stored); } catch (e) { console.warn('[identity] stored identity did not decrypt', e); }
      }
      if (sk) { this.adopt(sk, false); return; }
      // Never overwrite or delete a stored identity we could not read: it may
      // become readable again (e.g. IndexedDB recovers). Run on a session key.
      this.adoptSessionKey(await readLegacyHexKey(),
        masterKey ? 'Your saved identity could not be unlocked on this device.' : 'Secure storage is unavailable.');
      return;
    }

    // 2. No encrypted identity yet: migrate an older build's key, or create one.
    const legacyHex = await readLegacyHexKey();
    if (!masterKey) {
      // Can't store safely. Leave any legacy copy exactly where it is.
      this.adoptSessionKey(legacyHex, 'Secure storage is unavailable.');
      return;
    }

    const sk = legacyHex ? hexToBytes(legacyHex) : nostrTools.generateSecretKey();
    try {
      const record = await encryptKey(masterKey, sk);
      localStorage.setItem(ENCRYPTED_KEY_STORAGE, record);
      // Read back before removing anything the identity could be rebuilt from.
      const check = await decryptKey(masterKey, localStorage.getItem(ENCRYPTED_KEY_STORAGE) || '');
      if (!check || !sameBytes(check, sk)) throw new Error('read-back mismatch');
    } catch (e) {
      console.warn('[identity] failed to persist encrypted identity', e);
      // No record existed before this call, so whatever is there now is our
      // own unverified write. Remove it; the legacy copy (if any) is untouched.
      try { localStorage.removeItem(ENCRYPTED_KEY_STORAGE); } catch { /* ignore */ }
      this.adoptSessionKey(legacyHex, 'Your identity could not be saved on this device.');
      return;
    }

    // Safely stored: now remove plaintext/legacy copies of secret keys.
    try {
      if (legacyHex) localStorage.removeItem(LEGACY_NOSTR_KEY);
      localStorage.removeItem(LEGACY_IDENTITY_KEY); // old safety-number key, plaintext, no longer used
      localStorage.removeItem(LEGACY_RSA_KEYPAIR);  // retired RSA keypair, plaintext JWK
    } catch { /* ignore */ }
    this.adopt(sk, false);
  }

  private adopt(sk: Uint8Array, ephemeral: boolean) {
    this.secretKey = sk;
    this.publicKey = nostrTools.getPublicKey(sk);
    this.ephemeral = ephemeral;
    if (!ephemeral) {
      // Public key is not secret; other services read it for display/presence.
      try { localStorage.setItem('xitchat_pubkey', this.publicKey); } catch { /* ignore */ }
    }
  }

  /** Session-only identity: nothing is written, nothing is deleted. */
  private adoptSessionKey(legacyHex: string | null, reason: string) {
    this.loadError = reason;
    this.adopt(legacyHex ? hexToBytes(legacyHex) : nostrTools.generateSecretKey(), true);
    console.warn(`[identity] ${reason} Using a temporary identity for this session.`);
    try {
      window.dispatchEvent(new CustomEvent('identityWarning', { detail: { reason, ephemeral: true } }));
      window.dispatchEvent(new CustomEvent('newTransmission', {
        detail: { message: `IDENTITY: ${reason} This session uses a temporary identity; restart the app to retry.`, type: 'system' }
      }));
    } catch { /* non-browser */ }
  }

  /** True when running on a temporary key that will not survive a restart. */
  isEphemeral(): boolean {
    return this.ephemeral;
  }

  getLoadError(): string | null {
    return this.loadError;
  }

  /** Secret key bytes. Throws if init() has not completed. */
  getSecretKey(): Uint8Array {
    if (!this.secretKey) throw new Error('Identity not initialised');
    return this.secretKey;
  }

  getSecretKeyHex(): string {
    return bytesToHex(this.getSecretKey());
  }

  /** Synchronous accessor; null until init() has completed. */
  getPublicKeySync(): string | null {
    return this.publicKey;
  }

  async getPublicKeyHex(): Promise<IdentityPublicKey> {
    await this.init();
    const pk = this.publicKey;
    if (!pk) throw new Error('Identity not initialised');
    return pk;
  }

  /**
   * Safety number for a contact, derived from both x-only Nostr pubkeys.
   * Both sides compute the same value; compare it in person or via QR.
   */
  async getSafetyNumber(peerPubkeyHex: string): Promise<string> {
    const a = (await this.getPublicKeyHex()).toLowerCase();
    let b = peerPubkeyHex.replace(/^0x/i, '').toLowerCase();
    // Accept legacy 128-hex (x||y) keys by taking the x coordinate.
    if (/^[0-9a-f]{128}$/.test(b)) b = b.slice(0, 64);
    const [p1, p2] = a < b ? [a, b] : [b, a];
    const input = new TextEncoder().encode(`xitchat-safety-v2|${p1}|${p2}`);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    const view = new DataView(hash.buffer);
    // 6 groups of 5 digits
    return [0, 4, 8, 12, 16, 20]
      .map(offset => String(view.getUint32(offset) % 100000).padStart(5, '0'))
      .join(' ');
  }

  /** Call after wiping the node so a fresh identity is created next init(). */
  reset(): void {
    this.secretKey = null;
    this.publicKey = null;
    this.initPromise = null;
    this.ephemeral = false;
    this.loadError = null;
    try {
      localStorage.removeItem(ENCRYPTED_KEY_STORAGE);
      localStorage.removeItem(LEGACY_NOSTR_KEY);
    } catch { /* ignore */ }
  }
}

export const identityService = new IdentityService();
