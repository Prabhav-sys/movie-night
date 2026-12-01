# Movie Night

Movie Night is a self-hosted prototype for a small group: browser-to-browser camera, microphone and screen sharing, room chat and reactions. A Node.js WebSocket server provides signaling. Rooms and chat are temporary, not accounts or persistent storage.

## Run locally

Install Node.js 18+ and run:

```sh
npm install
npm start
```

Open http://localhost:3000. For other devices, deploy on an HTTPS server that supports WebSockets. Only share content you have permission to share.

## Deploy on Render

Push the contents of this folder to a GitHub repository, connect that repo to Render, and create a **Web Service** (not a static site). Set runtime Node, build command `npm install`, start command `npm start`, and leave root directory blank if package.json is at the repo root. No environment variables are required for basic STUN-only operation. Render assigns PORT automatically. `/health` returns `ok`.

Use exactly one server instance: room state exists in memory and separate instances cannot communicate. Deploys/restarts interrupt connections and clear room membership. The browser attempts to reconnect and rebuild connections; chat history is not recovered. Free Render instances can sleep, have quotas, and may restart. For more reliable long sessions, use an always-on paid single-instance web service or a properly maintained VPS, plus TURN. Neither eliminates interruptions.

## Optional TURN relay (recommended for restrictive networks)

A separate TURN service is NOT included or automatically provisioned. Obtain a TURN service supporting TURN REST API / coturn shared-secret authentication. Set the following environment variables on your web service:

- `TURN_URLS`: comma-separated public TURN URIs, for example `turn:your-turn-host:3478?transport=udp,turns:your-turn-host:5349?transport=tcp`. Replace these with the real provider's URIs.
- `TURN_SECRET`: the shared secret configured on your TURN service for time-limited credentials. Never put this secret in the repository. The app creates client credentials valid for 24 hours.

The service must support HMAC-SHA1 time-limited credentials (coturn `use-auth-secret`); static username/password-only providers require a code change. Configure the relay's network, firewall, TLS and ports according to the provider's instructions. TURN can consume substantial bandwidth and may cost money. Verify by testing on restrictive networks and using browser WebRTC diagnostics. Without TURN, connections may fail. Shared-secret credentials are sent to clients and can be used by them during their lifetime; limit, monitor and secure your relay before any public launch. Your secret itself is not sent to clients.

## Movie sharing

On desktop Chrome or Edge, open a permitted local movie file in a different browser tab (drag the file into a new tab if supported). In Movie Night choose Share screen, select that tab, and enable Share tab audio. Playback is controlled in the shared tab. Do not share the Movie Night tab itself or you will see an infinite mirror. DRM-protected streams may be blocked. Browser, OS, codec and audio capture support vary. Mobile screen sharing varies. If capture stops, the presenter must share again.

## Limits and testing

- The current design is a peer-to-peer mesh, maximum 12 participants. The presenter's upload grows with the number of viewers; practical capacity may be much smaller than 12. A selective forwarding unit (SFU) is needed for larger or more reliable groups; none is included.
- Automatic WebSocket reconnection uses retry backoff and rejoins with live tracks when possible. WebRTC ICE restarts are attempted on connection failure. Recovery depends on the network, browser, and TURN availability and cannot be guaranteed. User permissions or stopped capture tracks cannot be silently restored.
- Rooms are not authenticated or encrypted at rest, chat is not persisted, and anyone with a room code can join. WebRTC media uses transport encryption; TURN sees network metadata. This is not a hardened public service.
- To test before a real event: use 2+ real devices on separate networks; verify camera, microphone, movie audio and chat; briefly disconnect/reconnect each device and restart the server; check recovery and any need to reshare; then perform a representative 5–8 hour test while monitoring network use and errors. Such a long-duration real-device test was not run in this workspace.
