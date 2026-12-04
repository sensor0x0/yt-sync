# yt-sync

Lightweight, static web app which synchronises YouTube playback between multiple clients (your friends).

yt-sync is "serverless", and uses WebRTC to establish peer-to-peer connections.

I highly recommend you, and all viewers, use [uBlock Origin](https://github.com/gorhill/ublock) to avoid  ads on the site.

## Features

- Everyone stays synced to the host within milliseconds.
- Small playback drifts are corrected by temporarily speeding up or slowing down the player
- Shared video queue with playlist support
- Configurable room permission and admin roles
- Automatic host migration when the host leaves
- Optional pause-on-buffering (for your laggy friend)
- Force resync button
- SponsorBlock support (off by default)

## How it works

yt-sync uses Trystero with its Nostr strategy for room discovery and signalling (so you nor I need to host anything). WebRTC handles actual P2P connections, using Cloudflare STUN to help NAT traversal.

Once everyone is connected, they communciate directly with each other. The host's state is broadcast to viewers and everyone follows it.

yt-sync checks how far out of sync everyone is and corrects their playback by adjusting speed or seeking when necessary.

## Sync accuracy

The sync engine uses three ranges:

| Drift | Correction |
| ---- | ---- |
| ≤45ms | No correction |
| 45-600ms | Adjusts playback speed |
| >600ms | Seeks to expected position|

Once drift falls below 20ms, the playback speed returns to normal.

Clock synchronisation starts with 8 pings at 150ms intervals, followed by one ping every 1.5 seconds. The last 16 measurements are retained and slower measurements are filtered out.

The host also broadcasts a timeline update every 2 seconds to keep everyone anchored.

## Running locally

Simply spin up a local HTTP server such as Python's http.server:
`python3 -m http.server 8080`

Then open `http://localhost:8080` in your web browser.

## Tests

Unit tests run in the browser. Start a local server and open `http://localhost:8080/tests/`.

## Limitations

- No TURN server. Some restrictive networks may prevent P2P connections.
- Some YouTube videos have embedding disabled and won't play.
- YouTube adverts can put viewers out of sync ([solution](https://github.com/gorhill/ublock))
- Designed for smaller groups

## Contributing

Contributions, suggestions, and bug reports are welcome.

The project is intentionally kept lightweight, please remember this.