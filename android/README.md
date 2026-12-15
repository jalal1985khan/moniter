# Gecko.v2 Build for Android 1.0.8

Sign in with your Gecko.v2 desktop username and password. The native app uses the same HTTPS API at https://api.pokemonplay.space. It does not require SSH, a server address or a private key. The previous tunnel preferences are removed on startup.

The APK packages the desktop Overview, Practice, Predictions, Charts, Odds, History, Controls, Settings and Start session screens. Live view uses a separate Android WebView. The monitor login stays outside the game. The game can require a separate sign-in.

Use a demo account for verification. Stop capture on other devices before starting mobile capture to avoid duplicate rounds. Settings and sessions affect the shared account, including an armed desktop. Mobile capture uses its own device ID. Only a session started from this phone during this login with Auto-click enabled can be armed here. Position modes appear in Start session when Auto-click is enabled. The phone starts disarmed and leaving Live view or backgrounding the app disarms it. A submitted order cannot be cancelled by disarming. A pending receipt survives restart. Check My Bet before reviewing a phone receipt. Desktop holds must be reviewed on the original desktop.

The Android reader supports top-level and accessible same-origin documents. The executor requires a readable top-level table, the original HTTPS origin, a recognizable stake field and a matching structured receipt. Cross-origin frames, video-only markets and mobile sites with different markup may require manual play or desktop capture. Desktop combinations come from the latest 100 claims. Desktop single stakes are absent from that API. Phone history retains the latest 300 verified orders locally. Mobile active-session round counts use the latest 200 account results.

Login tokens stay in memory. Sign out requests revocation and clears the local session. If offline, server revocation may fail. The backend expires tokens after 12 hours.

## Build and test

Use JDK 17 and Android SDK 35. From this directory run

```sh
./gradlew assembleDebug
node tests/screens.cjs
node tests/execution.cjs
adb install -r dist/Gecko.v2-Build-1.0.8-debug.apk
```

Android 8 or newer is required. This is a debug build. To test, sign in with a demo account, compare the balance and recent results to the desktop, then sign out.

## Browser privacy

Both WebViews use the native Android browser User-Agent without app branding. Account requests and CSV export keep the versionless User-Agent `Browser`. This does not conceal IP addresses, sign-in identities, device identifiers required by the monitor API, or all browser features. Older WebView providers may add their own headers. Verify compatibility on the intended device before use.
