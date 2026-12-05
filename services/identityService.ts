// Identity service — the ONE identity for XitChat is a Nostr (secp256k1/BIP-340)
// keypair. The same key signs every mesh event, receives NIP-17 private
// messages, and backs the safety number shown on the verify-peer screen.
//
// Storage: the 32-byte secret key is encrypted at rest with the device's
// non-extractable AES-GCM master key (IndexedDB, see secure-key-store.ts) and
// the ciphertext is kept in localStorage. Older builds stored the key as
// plaintext under `xitchat_nostr_key`; that copy is migrated and deleted on
// first run. If WebCrypto/IndexedDB is unavailable the key is kept in memory
// for the session only and re-generated next launch (never written in the clear).

import * as nostrTools from 'nostr-tools';
import { getOrCreateDeviceMasterKey } from './secure-key-store';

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

function readLegacyHexKey(): string | null {
  try {
    const raw = localStorage.getItem(LEGACY_NOSTR_KEY);
    if (!raw) return null;
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* stored unquoted */ }
    return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
  } catch {
    return null;
  }
}

class IdentityService {
  private secretKey: Uint8Array | null = null;
  private publicKey: string | null = null;
  private initPromise: Promise<void> | null = null;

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

  private async load(): Promise<void> {
    let sk: Uint8Array | null = null;
    let masterKey: CryptoKey | null = null;

    try {
      masterKey = await getOrCreateDeviceMasterKey();
    } catch (e) {
      console.warn('[identity] secure storage unavailable; key will not persist', e);
    }

    // 1. Encrypted key from a previous run
    if (masterKey) {
      try {
        const stored = localStorage.getItem(ENCRYPTED_KEY_STORAGE);
        if (stored) {
          const { iv, ct } = JSON.parse(stored);
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) as BufferSource }, masterKey, fromB64(ct) as BufferSource);
          const bytes = new Uint8Array(plain);
          if (bytes.length === 32) sk = bytes;
        }
      } catch (e) {
        console.warn('[identity] could not decrypt stored identity', e);
      }
    }

    // 2. Migrate the plaintext key written by older builds (keeps the same npub)
    if (!sk) {
      const legacy = readLegacyHexKey();
      if (legacy) sk = hexToBytes(legacy);
    }

    // 3. New identity
    if (!sk) sk = nostrTools.generateSecretKey();

    this.secretKey = sk;
    this.publicKey = nostrTools.getPublicKey(sk);

    if (masterKey) {
      try {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, masterKey, new Uint8Array(sk) as BufferSource));
        localStorage.setItem(ENCRYPTED_KEY_STORAGE, JSON.stringify({ iv: toB64(iv), ct: toB64(ct) }));
        // Only remove plaintext copies once the encrypted copy is safely written.
        localStorage.removeItem(LEGACY_NOSTR_KEY);
        localStorage.removeItem(LEGACY_IDENTITY_KEY);
        localStorage.removeItem(LEGACY_RSA_KEYPAIR);
      } catch (e) {
        console.warn('[identity] failed to persist encrypted identity', e);
      }
    }

    // Public key is not secret; other services read it for display/presence.
    try { localStorage.setItem('xitchat_pubkey', this.publicKey); } catch { /* ignore */ }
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
    return this.publicKey!;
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
    try {
      localStorage.removeItem(ENCRYPTED_KEY_STORAGE);
      localStorage.removeItem(LEGACY_NOSTR_KEY);
    } catch { /* ignore */ }
  }
}

export const identityService = new IdentityService();
