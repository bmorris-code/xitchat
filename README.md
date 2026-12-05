# XitChat

**Mxit-style chat that works with or without data.**

XitChat is an open-source chat app for Android and the web. It talks to people nearby over Bluetooth and Wi-Fi Direct when there is no internet, and to anyone in the world over Nostr relays when there is. Private messages are end-to-end encrypted on every path. Rooms, a community feed, a trade board and a few games sit on top.

<!-- Demo GIF coming soon: docs/media/demo.gif (two phones chatting in airplane mode) -->

[Web app](https://xitchat.vercel.app) · [Join the Android test](#install) · [How it works](#how-it-works) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

> **Status:** early and actively developed. The Android app is in closed testing on Google Play. There is no iOS app. The code has not had an external security audit.

---

## Features

### Offline mesh (Android)
- **Bluetooth LE mesh** with a XitChat-only service ID, MTU negotiation and framed messages, so long messages arrive whole.
- **Wi-Fi Direct** with length-prefixed frames, connection limits and timeouts.
- **LAN relay**: a small WebSocket relay (`mesh-relay.js`) for browser ↔ phone chat on the same network.
- **Store-and-forward**: messages carry a TTL and hop count, are deduplicated by event id, and are passed on by nearby phones until they reach the recipient or the internet.

### Internet (Nostr)
- **Private messages** as [NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md) gift wraps (NIP-44 encryption, NIP-59 seals), readable by any NIP-17 client.
- **One identity**: your Nostr key is your XitChat identity on every transport.
- **Public rooms** by area (geohash) and by name: city rooms (#joburg, #capetown, #durban …) and campus rooms (#wits, #uj, #uct, #stellies …).
- **Radar**: see who is on XitChat nearby or online. Presence is signed and shares only a handle and a ~5 km area. You can switch it off.

### Community
- **The Buzz**: a public feed of real posts from people on XitChat (no generated content).
- **Local Trade**: a classifieds board using [NIP-99](https://github.com/nostr-protocol/nips/blob/master/99.md) listings. No payments in the app.
- **Pics Gallery**: public picture posts ([NIP-68](https://github.com/nostr-protocol/nips/blob/master/68.md)), shrunk before sharing.
- **Play Lounge**: two-player Tic-Tac-Toe with your contacts over private messages, plus single-player Snake.
- **XC points**: a game score for daily logins, posts and games. **XC has no cash value.**
- **XitBot**: an AI chat assistant (needs internet; uses a server-side proxy).
- **Slash commands**: `/join #room`, `/msg @contact`, `/nick`, `/me`, `/who`, `/mute`, `/block`, `/clear`, `/help`.
- **Data saver**: photos and videos load only when you tap them.

### Safety
- **Message requests**: messages from people you haven't added land in a separate Requests list. Links are disabled, images are hidden and no read/delivery receipts are sent until you accept.
- **Verified contacts**: "VERIFIED" only appears for people you added by invite link or safety-number check.
- **Block and report** on chats, posts, listings and pictures. Reports open a pre-filled email to the safety team; nothing is sent automatically.

## How it works

Every message, private or public, is a signed Nostr event. That one format travels over any path, so a message can start on Bluetooth and finish over a relay without changing.

```mermaid
flowchart LR
    A["Your phone<br/>Nostr identity key<br/>signs + seals"] -->|Bluetooth LE| R{{"Router<br/>dedupe · TTL · hops"}}
    A -->|Wi-Fi Direct / LAN| R
    A -->|Nostr relays| R
    R --> B["Their phone<br/>checks signature<br/>opens messages meant for it"]
    R -.->|"sealed, can't read"| C["Phones in between<br/>store and forward"]
    C -.-> B
```

- Private messages are NIP-17 gift wraps addressed to the recipient. Phones and relays in between only see a sealed envelope.
- Public items (rooms, Buzz, listings, pictures, presence) are signed events anyone can read and verify.
- Unsigned or forged payloads are dropped and never relayed.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy and security

| | Who can read it |
|---|---|
| Private messages | Only you and the recipient. Relays see the recipient's public key and a randomised timestamp, not the sender or content. |
| Rooms, Buzz, Trade, Gallery | Public. Anyone on XitChat or Nostr can read them. |
| Radar presence | Public: your handle and a ~5 km area (5-character geohash). Off switch in the app. |
| Your secret key | Stays on your device, encrypted at rest with a non-extractable device key. |

Known limits:
- No external security audit yet. Don't rely on XitChat for high-risk situations.
- XitChat does **not** use Tor and does not hide your IP address from relays or nearby peers.
- The web app's Wi-Fi peer setup still uses a public channel and exposes IP addresses.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Install

- **Web:** [xitchat.vercel.app](https://xitchat.vercel.app) (internet features only; no Bluetooth or Wi-Fi Direct in browsers).
- **Android (Google Play, closed test):** join the [XitChat Testers group](https://groups.google.com/g/xitchat-testers), then [opt in to the test](https://play.google.com/apps/testing/com.xitchat.app). Please keep the app installed for 14 days; Google needs this before public release.
- **Android APK:** will be attached to [GitHub Releases](https://github.com/bmorris-code/xitchat/releases) for each release.
- **iOS:** not available.

## Build from source

Requirements: Node.js 20, pnpm 10, and for Android: JDK 17 and the Android SDK (compile/target SDK 36).

```bash
git clone https://github.com/bmorris-code/xitchat.git
cd xitchat
pnpm install
pnpm dev                 # web app on http://localhost:3000
```

Android (Capacitor 6):

```bash
pnpm build:mobile
pnpm --package=@capacitor/cli@6.2.1 dlx cap sync android   # see note below
cd android && ./gradlew assembleDebug
```

> `package.json` overrides `tar` to v7, which breaks the Capacitor 6 CLI's `cap sync`. Running the CLI through `pnpm dlx` avoids the override. CI does the same.

Server-side functions (Vercel, `api/`) need these environment variables: `GROQ_API_KEY`, `GEMINI_API_KEY`, `ABLY_API_KEY`. The client reads `VITE_API_BASE_URL` and `VITE_ABLY_AUTH_URL`. Keys never ship in the app.

Release signing uses `android/keystore.properties` (see `keystore.properties.example`); never commit real keys.

CI (`.github/workflows/`): `android-preflight.yml` runs source checks, the web build and a Gradle debug build. `ci-cd.yml` builds signed release artifacts when signing secrets are configured and can upload a draft to the Play closed-testing track on manual dispatch.

## Nostr compatibility

| What | Spec |
|---|---|
| Private messages | NIP-17 (kind 14 inside kind 13 seal inside kind 1059 gift wrap), NIP-44 v2, NIP-59 |
| Legacy DMs | NIP-04, receive only (deprecated) |
| Trade listings | NIP-99, kind 30402 |
| Pictures | NIP-68, kind 20 |
| Buzz posts | kind 1 tagged `t=xitchat-buzz` |
| Radar presence | kind 30315, `d=xitchat-presence` |
| Mesh public events | ephemeral kind 20420 |

## Roadmap

- Run the Android mesh in a native foreground service so it keeps working with the screen off.
- Default relay set plus a XitChat relay with NIP-42 AUTH and kind 10050 inbox relays.
- Move the web app's Wi-Fi peer setup off the public channel.
- Generate invite QR codes on the device.
- Room moderation tools for room owners.
- External security review.
- Public release on Google Play after closed testing.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and look for issues labelled `good first issue`.

## License

[MIT](LICENSE)
