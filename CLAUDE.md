# Point Gomoku

A two-player bidding gomoku game in the browser. Each round the selector picks three
consecutive empty points, both players bid in secret, and the higher bid places each stone.
Exactly five in a row wins. It can be played online (browser to browser over WebRTC) or on
one device (hot-seat). It's a static site with no server, no build step and no dependencies
beyond PeerJS from a CDN.

Personal project of Gary's, under his own GitHub account (`gary-dandm`), not D-M-Creative.
The original brief is `docs/spec.txt`.

## Where to change what

| What | Where |
|---|---|
| Rules (selection, bids, ties, carryover, win check, draws) | `js/engine.js` (pure functions, no DOM) |
| Round timings (90 s select, 60 s bid), fresh points (10) | constants at the top of `js/engine.js` |
| Sealed bids (commit and reveal hashing) | `js/commit.js` |
| Online connection (PeerJS host/guest, reconnects, room code) | `js/net.js` |
| Game flow, timers, online sync, all rendering and events | `js/app.js` |
| Sound effects (synthesised, no files) | `js/sound.js` |
| Page structure, start screen, dialogs, rules text | `index.html` |
| Colours, sizes, spacing, animation (all variables in `:root`) | `css/style.css` |
| Unit tests | `test/engine.test.js` (`npm test`, Node's built-in runner) |
| PeerJS version | `<script>` tag in `index.html` (pinned to 1.5.5) |

## How it works

- **Authority.** In local play the page applies every rule. Online, the host's page is the
  authority: it holds the game, runs the timers and broadcasts `{t:'sync', session}` after every
  change. The guest sends intents (`select`, `commit`, `reveal`, `next`, `rematch`) and renders
  what it gets. The host is always player index 0 and the guest index 1; colours are separate.
- **Sealed bids.** Each player sends `sha256(round|player|bids|salt)` first. Only once both
  hashes are in does each side reveal. The host checks the guest's reveal against its hash
  (a mismatch means automatic bids). The guest checks the host's reveal from `session.lastProof`
  and that its own bids were used unchanged (a mismatch shows a warning banner). The player index
  in the hash stops one side copying the other's hash to force ties.
- **Persistence.** Everything is in `localStorage` key `point-gomoku:v1`. Timers are stored as
  deadlines (epoch ms), so a refresh keeps the clock. A host refresh reclaims the same PeerJS id
  (`point-gomoku-v1-<code>`, retried while the old socket expires) and the guest's retry loop
  finds it again. The guest is recognised by a token, so a third person can't take the seat.
- **Hot-seat.** Bids are taken one after the other behind a "pass the device" screen. Each
  player's 60 s starts when they reveal their screen, not when the round starts.

## Rule decisions (where the brief was silent or contradictory)

Decided 6 Dec 2026, by default and stated to Gary:

- Timeout auto-bid shares out **everything available**: 1 per slot, then (available − 3) split
  evenly, remainder on Slot 1. With 10 points that's 4/3/3 as the brief says.
- Same number of fives in the same round: the **game ends as a draw**.
- No three consecutive empty points left: the **game is a draw**.
- The selection clock is visible but only shows "Time's up". Play waits for the selection, as
  the brief chose.
- One stone completing two fives counts as **two lines** for the tiebreak. A run of six or more
  counts as zero.
- The max on one slot is available − 2. It's the same rule as "at least 1 on each slot".
- Only the next selector can start the next round online, so the other player can't skip past
  the reveal.

## Testing

- `npm test` runs the rules and sealed-bid tests (14, all passing on 6 Dec 2026).
- For a browser test, `npm run serve`, then open http://localhost:8080. ES modules don't load
  from `file://`.
- Headless Chromium can't open a WebRTC channel between two contexts unless it's launched with
  `--disable-features=WebRtcHideLocalIpsWithMdns`, because mDNS hides local IPs. That's a test
  quirk, not a bug. Real browsers connect.

## Known limits

- WebRTC fails on some strict networks (corporate firewalls, some mobile carriers) because
  there's no TURN relay. The fix is option 3 from the original discussion: a Cloudflare Worker
  with Durable Objects holding each room. Only `js/net.js` and the host/guest split would change.
- PeerJS's public signalling server (0.peerjs.com) is a free service with no guarantees.
- Hot-seat bids sit in `localStorage` until both are in, so anyone with devtools could read them.
  That's acceptable for players sharing one device.
- If the host closes the tab, the game pauses until they come back.

## Open

- [ ] AI opponent (Easy / Medium / Hard). Deferred. The brief marks it optional.
- [ ] 19×19 on a phone: intersections are about 18 px apart. A zoom or tap-to-confirm may be needed.

## Deploy

GitHub Pages from the `main` branch root of `gary-dandm/point-gomoku`. Pages also serves the
non-game files (CLAUDE.md, tests, docs). Nothing in them is sensitive.

## Ship

- check: `node --test`
