# Show HN

**Title:** Show HN: XitChat – Mxit-inspired chat over Bluetooth mesh and Nostr

**Body:**

Hi HN, I'm a developer in South Africa. XitChat is an open-source chat app inspired by Mxit (a huge feature-phone chat app here in the 2000s) and by BitChat.

The idea: chat with people near you even with no data, and with anyone when you're online. Mobile data is expensive here, so working offline matters.

How it works:
- Every message is a signed Nostr event. Private messages are NIP-17 gift wraps (NIP-44 + NIP-59), and the same envelope goes over Bluetooth LE, Wi-Fi Direct, a LAN relay, WebRTC or Nostr relays.
- Phones in between forward sealed messages they can't read (TTL, hop count, dedup by event id, kept until ACKed).
- The Android side is Capacitor 6 with native plugins for BLE (MTU negotiation, framing and reassembly) and Wi-Fi Direct (length-prefixed frames).
- Public features use standard kinds: NIP-99 listings, NIP-68 pictures, signed presence with a ~5 km geohash area.
- Strangers' messages go to a requests inbox with links disabled and no receipts.

Limits, honestly:
- No external security audit yet.
- No Tor, so relays see your IP.
- Background mesh needs a native foreground service that isn't built yet.
- No iOS.
- The web app can't use Bluetooth.

Code (MIT): https://github.com/bmorris-code/xitchat
Web: https://xitchat.vercel.app

I'd love feedback on the envelope/routing design and on what breaks.
