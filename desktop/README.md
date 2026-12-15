# Gecko.v2 Build for Mac

Enter the game address and click **Start capture**. The game opens in the desktop app's **Live** tab. Log in and interact with it there. Captured rounds, settings, sessions, and login cookies are stored on this Mac. The monitor’s game automation runs in the embedded browser. Auto-click requires confirmation before it is enabled. It chooses one time per 30-second round, starting between 5 and 25 seconds after betting opens, and skips submission when five seconds remain.

## Round sync

Open **Gecko.v2 Build → Server settings** to choose **This Mac only**, an **SSH tunnel**, or a **Direct address**. The app uploads captured rounds in batches and retries when the server is unreachable. The local game and history remain available while sync is offline.

The destination must run a version of this project that supports `POST /api/sync/rounds`. On the server, start the monitor with `MONITOR_DATA_ONLY=1 npm start` to accept uploads and reject game-control requests. The API binds to loopback. Use the app's SSH option or a trusted HTTPS endpoint that forwards to it.

New uploads include any odds recorded before the result. A receiving server with quote support can review one capture source at a time with `GET /api/history/strategy-review?source=<source-id>`. Missing upload positions break the review sequence, and uploads from different desks are scored separately.

## Run or build

```bash
cd desktop
npm install
npm start
npm run dist:mac
```

The Mac build creates locally signed Apple silicon and Intel ZIPs in `dist/release-1.0.20/`. These builds are not notarized. Both Mac and Windows builds exclude server.json. Run `./node_modules/.bin/electron privacy-check.cjs` to verify browser metadata against a loopback server.
