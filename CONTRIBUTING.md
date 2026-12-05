# Contributing to XitChat

Thanks for helping. Small, focused pull requests are easiest to review.

## Setup

```bash
git clone https://github.com/bmorris-code/xitchat.git
cd xitchat
pnpm install          # pnpm 10, Node 20
pnpm dev              # http://localhost:3000
```

Android: JDK 17, Android SDK 36, then:

```bash
pnpm build:mobile
pnpm --package=@capacitor/cli@6.2.1 dlx cap sync android
cd android && ./gradlew assembleDebug
```

Bluetooth and Wi-Fi Direct only work on real Android phones; test mesh changes on two devices.

## Flow

1. Open or pick an issue first for anything bigger than a small fix.
2. Branch from `main`: `fix/short-name` or `feat/short-name`.
3. Keep commits focused, with messages that say what changed and why.
4. Open a pull request using the template. CI must pass (source checks, web build, Android Gradle build).
5. Don't commit secrets: `.env`, keystores, `keystore.properties`, service-account JSON.

## Tests

- Command parser: `node --experimental-strip-types scripts/test-chat-commands.mjs`
- Android frame format: `android/app/src/test/java/com/xitchat/app/MeshFramesTest.java` (runs with Gradle unit tests).
- For UI changes, test with two browser profiles (two separate identities) and describe what you checked in the PR.

## Code style

- TypeScript + React function components. Prefer small services in `services/` over logic in `App.tsx`.
- Never use `innerHTML` with any data that could come from another user; use React or `services/safeDom.ts`.
- Anything received from the network must be a signed event; take the sender from the verified signature, never from a field inside the payload.
- Private content never goes on a public Nostr kind.
- Use `services/contactPolicy.ts` for anything that shows content from other people (block, requests, defanged links).
- Don't add dependencies without discussing it in the issue first; the lockfile must stay in sync (`pnpm install --frozen-lockfile` in CI).

## Good first issues

- Generate invite QR codes on the device instead of api.qrserver.com.
- Show a contact's saved name everywhere instead of the handle they claim.
- Profile screen: label the hex key correctly and show the npub; show the version from `package.json`.
- Translations (isiZulu, isiXhosa, Afrikaans, Sesotho) in `locales/`.
- Unit tests for `services/geo.ts`, `services/contactPolicy.ts` and `services/games/tictactoeLogic.ts`.
- Accessibility: labels and focus order in chat and rooms.

## Security issues

Please report privately; see [SECURITY.md](SECURITY.md).
