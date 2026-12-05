# r/privacy

**Title:** XitChat: open-source chat using Nostr NIP-17 + an offline Bluetooth mesh. Looking for critique

**Body:**

I'm building XitChat and would value critical eyes on the privacy model.

What it does:
- **Private messages:** NIP-17 gift wraps (NIP-44 v2 + NIP-59), used on every transport, including Bluetooth/Wi-Fi Direct.
- **Relay view:** relays see the recipient key and a randomised timestamp, not the sender or content.
- **Keys:** the identity key stays on the device, encrypted with a non-extractable WebCrypto key.
- **Strangers:** messages from unknown keys go to a requests inbox, with no receipts or link previews.

What it doesn't do (stated in SECURITY.md):
- no Tor, so relays and nearby peers see your IP or device;
- no external audit yet;
- public features (rooms, feed, presence with ~5 km area) are public by design.

Threat model and known limitations: https://github.com/bmorris-code/xitchat/blob/main/SECURITY.md

What would you want fixed before you'd trust it?
