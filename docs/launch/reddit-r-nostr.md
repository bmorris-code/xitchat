# r/nostr

**Title:** XitChat – NIP-17 chat that also works offline over Bluetooth / Wi-Fi Direct (open source)

**Body:**

I've been building XitChat, a Mxit-style social chat app, on top of Nostr:

- One Nostr key is the user's identity everywhere.
- DMs are NIP-17 gift wraps on every transport, including the offline Bluetooth/Wi-Fi mesh, so a message can start on Bluetooth and finish over a relay unchanged.
- Local Trade uses NIP-99 (kind 30402) and the gallery uses NIP-68 (kind 20).
- Presence is kind 30315 with a coarse 5-char geohash.

Still to do: kind 10050 inbox relays, NIP-42 AUTH on our own relay, and an audit.

Repo: https://github.com/bmorris-code/xitchat. Interop testing with other NIP-17 clients and code review are very welcome.
