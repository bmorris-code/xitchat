# XitChat architecture

XitChat is a React + Vite app wrapped with Capacitor 6 for Android. The UI is web code; Bluetooth and Wi-Fi Direct are native Android plugins. Everything that crosses a network is a signed Nostr event.

```mermaid
flowchart TB
    UI["App.tsx + components/"] --> Router["services/hybridMesh.ts<br/>router: routes, dedupe, TTL, store-and-forward"]
    UI --> Pub["services/publicEvents.ts<br/>signed public events"]
    Router --> Env["services/meshEnvelope.ts<br/>NIP-17 wrap/open, signed frames"]
    Env --> Id["services/identityService.ts<br/>one Nostr key"]
    Router --> BT["workingBluetoothMesh.ts<br/>→ BluetoothMeshPlugin.java"]
    Router --> WF["wifiP2P.ts<br/>→ WiFiDirectPlugin.java"]
    Router --> LAN["localMeshRelay.ts<br/>→ mesh-relay.js"]
    Router --> RTC["ablyWebRTC.ts"]
    Router --> NS["nostrService.ts<br/>relays, NIP-17, presence"]
    Pub --> NS
    Pub --> Router
    Policy["contactPolicy.ts<br/>requests, block, report"] -.-> Router
    Policy -.-> UI
```

## Identity and crypto

| File | Role |
|---|---|
| `services/identityService.ts` | The single identity: a Nostr secp256k1 key. Migrates older stored keys, safety numbers for verification. |
| `services/secure-key-store.ts` | Non-extractable AES-GCM device key in IndexedDB; the identity is stored encrypted with it. |
| `services/meshEnvelope.ts` | Builds and opens envelopes. Private: NIP-17 gift wrap (kind 1059 → seal 13 → rumor 14, NIP-44). Public: signed ephemeral events (kind 20420). Frames carry TTL and hop count. Checks that the seal and rumor authors match. |
| `services/persistentSeen.ts` | Bounded set of seen event ids that survives restarts, so old requests aren't replayed. |
| `services/trustStore.ts` | Contacts you added (invite link or safety-number check). |

## Routing and transports

| File | Role |
|---|---|
| `services/hybridMesh.ts` | The router. Sends private messages on any available path, learns routes only from nonce-echo hellos, floods with TTL when there's no route, keeps a copy until an ACK arrives, drops unsigned or forged payloads, and never puts private content on a public channel. |
| `services/workingBluetoothMesh.ts` + `android/.../BluetoothMeshPlugin.java` | BLE central + peripheral, MTU 517, framed messages (`MeshFrames.java`) with reassembly limits. |
| `services/wifiP2P.ts` + `android/.../WiFiDirectPlugin.java` | Wi-Fi Direct with 4-byte length-prefixed frames, connection caps, glare handling. |
| `services/localMeshRelay.ts` + `mesh-relay.js` | Optional LAN WebSocket relay (dev and native only). |
| `services/ablyWebRTC.ts` | WebRTC data channels with Ably signalling; tokens from `api/ably-token.js`. |
| `services/nostrService.ts` | Relay pool, NIP-17 send/receive, legacy NIP-04 receive, presence (kind 30315), filtered subscriptions. |

## Safety

| File | Role |
|---|---|
| `services/contactPolicy.ts` | Message requests (unknown senders), accepted senders, block list, saved reports, link defanging. Blocked keys are dropped in `hybridMesh` before any processing. |
| `services/safeDom.ts` | DOM helpers that never use `innerHTML`. |

## Public content

| File | Role |
|---|---|
| `services/publicEvents.ts` | Sign, publish (relays + local mesh) and receive public events; verifies signatures and skips blocked authors. |
| `services/geohashChannels.ts`, `services/defaultRooms.ts` | Area rooms and named rooms (cities, campuses, lobby). |
| `components/BuzzView.tsx` | Buzz posts (kind 1, `t=xitchat-buzz`). |
| `services/realMarketplaceService.ts`, `components/MarketplaceView.tsx` | Local Trade (NIP-99, kind 30402). |
| `services/galleryService.ts`, `components/GalleryView.tsx` | Pictures (NIP-68, kind 20), shrunk on device. |
| `services/presenceBeacon.ts`, `services/realtimeRadar.ts`, `services/geo.ts`, `components/MapView.tsx` | Radar presence with a ~5 km geohash area. |

## Features

| File | Role |
|---|---|
| `services/games/*`, `components/games/*` | Tic-Tac-Toe over private messages (turn and replay checks), Snake single-player. |
| `services/xcEconomy.ts` | One XC points ledger with daily caps. No cash value. |
| `services/chatCommands.ts` | Slash command parser and recipient resolver (contacts and explicit keys only). |
| `services/dataSaver.ts`, `components/MediaGate.tsx` | Tap-to-load media. |
| `services/hybridAI.ts`, `services/gemini.ts`, `services/groq.ts`, `api/` | XitBot via server-side proxies with model allowlists and rate limits. |

## Server functions (`api/`)

Vercel functions keep API keys off the device: `groq.js`, `gemini.js` (AI proxies with allowlists, caps and per-IP rate limits) and `ably-token.js` (tokens scoped to the `xitchat-mesh` channel).
