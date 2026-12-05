// Vercel serverless function for Ably Token Authentication
// Keeps ABLY_API_KEY server-side — client receives a short-lived token, never the master key.

import Ably from 'ably';
import { setCors, rateLimit } from './_lib/guard.js';
import { verifyNostrAuth } from './_lib/nostrAuth.js';

// The only channel the app uses (services/ablyWebRTC.ts → currentRoom).
// WebRTC signalling only; message content travels as signed/encrypted frames.
const SIGNALING_CHANNELS = ['xitchat-mesh'];
const CLIENT_ID_PATTERN = /^[0-9a-f]{64}$/; // Nostr x-only pubkey

export default async function handler(req, res) {
  setCors(req, res, 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!rateLimit(req, res, { key: 'ably', limit: 10, windowMs: 60_000 })) return;

  const apiKey = process.env.ABLY_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'Realtime service not configured' });

  const clientId = String(req.query?.clientId || '').toLowerCase();
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    return res.status(400).json({ error: 'clientId must be a 64-char hex public key' });
  }

  // Proof of key ownership: a fresh kind 27235 event signed by clientId,
  // bound to this path and method (NIP-98). Stops anyone from taking a token
  // in someone else's name.
  const auth = verifyNostrAuth(req.headers?.authorization, {
    pubkey: clientId,
    method: 'GET',
    pathname: '/api/ably-token'
  });
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  try {
    const client = new Ably.Rest(apiKey);
    const capability = Object.fromEntries(
      SIGNALING_CHANNELS.map(ch => [ch, ['publish', 'subscribe', 'presence']])
    );
    const tokenRequest = await client.auth.createTokenRequest({
      clientId,
      capability,
      ttl: 3600 * 1000 // 1 hour
    });
    return res.status(200).json(tokenRequest);
  } catch {
    return res.status(500).json({ error: 'Could not generate token' });
  }
}
