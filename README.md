# Collab Sequencer

A browser step sequencer + synth/sample grid where multiple users join a room,
edit steps and parameter automation live over WebSockets, and share URLs to
snapshots or rendered WAVs.

## Stack

- **Monorepo:** npm workspaces — `shared` (types + protocol), `server` (Node + `ws`), `client` (React + Vite)
- **Audio:** Web Audio API with a lookahead scheduler against `AudioContext.currentTime` — scheduling never touches React state
- **Sync:** WebSocket room server with in-memory state, monotonic versioning, and snapshot save/load behind a swappable `RoomStore` interface

## Setup

```bash
npm install          # installs all three workspaces
npm run dev          # starts server (:8080) + client dev server (:5173) together
```

Open http://localhost:5173 in **two browser tabs** to jam with yourself. The
address bar carries `?room=<id>` — copy it to another machine/browser to join
the same room (same origin required for the MVP; the WS proxy in
`client/vite.config.ts` keeps everything on one port).

Other commands:

```bash
npm run typecheck    # tsc --noEmit across all workspaces
npm run build        # production client build -> client/dist
npm run start        # server only, serving client/dist (set SERVE_CLIENT=1)
```

## Layout

```
shared/src/
  model.ts       # Track, Pattern, AutomationLane, TransportState + defaults
  protocol.ts    # WebSocket message shapes (client->server commands, server->client events), Snapshot
server/src/
  store.ts       # RoomStore interface + MemoryStore (swap for Redis/Postgres later)
  rooms.ts       # RoomManager: state, presence, mutation handling, broadcast fan-out
  index.ts       # HTTP + WS server, /snapshot/:id redirects, static serving
client/src/
  audio/
    engine.ts    # SequencerEngine: lookahead scheduler, playhead anchor, WAV render
    voices.ts    # sub/lead/pluck synth voices (per-trigger graphs)
    drums.ts     # synthesized drum kit (kick/snare/hat/clap/crash — no sample files)
  net/
    socket.ts    # SyncSocket: reconnect + version-gap resync
    clockSync.ts # peer clock offset estimation (drift handling)
  state/useRoom.ts   # network <-> React bridge, room/user id helpers
  components/        # StepGrid, AutomationEditor, TransportBar, PresenceBar, ShareBar
  App.tsx            # composition root; engine lives in a ref, never re-created
```

## Design decisions (and the trade-offs they encode)

**Audio scheduling is outside React.** `SequencerEngine` owns the AudioContext
and runs a 25ms `setInterval` tick that queues audio events ~120ms ahead using
`AudioContext.currentTime`. React re-renders cannot cause jitter because no
render path schedules audio. The engine is created once in a ref in `App.tsx`.

**The grid doesn't re-render on every step.** Only the `<Playhead/>` component
inside `StepGrid` subscribes to the engine's `playhead` event, and it moves a
DOM element via ref (class/transform mutation) — zero React re-renders per
tick. Track rows are memoized and re-render only when pattern data changes.

**Automation drags don't flood the network or the grid.** `AutomationEditor`
draws to a canvas imperatively, updates a local ref during pointer moves,
throttles sends to ~15/sec while dragging, and sends the exact final curve on
release.

**Autoplay unlock.** Browsers require a user gesture before audio starts. The
engine is constructed suspended; `TransportBar` shows an "Enable Audio" button
that calls `engine.unlock()` (a `ctx.resume()` from the click handler). Play
controls are disabled until unlocked.

**Clock drift across peers.** Each client extrapolates its grid position from
an anchor (`anchorCtxTime`, `anchorPosition`, bpm) rather than accumulating
per-tick error, so long sessions don't drift. Peer alignment uses a
server-anchored transport (`anchoredAt`) plus the offset estimation in
`clockSync.ts`; residual sync error is bounded by network jitter (~10–50ms on
LAN). Sample-accurate sync would need scheduled future start times — the
engine's anchor fields are shaped for that upgrade.

**Concurrent edits: last-write-wins + version counter.** Every mutation bumps
a monotonic `version`; clients apply events in order and, if they see a gap
(missed broadcast), re-join to pull a full resync. Two users dragging the same
automation lane simultaneously will see flicker as each write lands — the final
state is deterministic (last broadcast wins everywhere). CRDT/OT is deliberately
out of MVP scope; the version counter makes the upgrade path clear.

**Persistence is a boundary, not a dependency.** The server talks to a
`RoomStore` interface (`loadRoom`/`saveRoom`/`deleteRoom`/snapshots). Swapping
`MemoryStore` for Redis or Postgres is a one-file change; no protocol or
handler edits. Rooms are dropped when the last user leaves (MVP); add a TTL in
the store when persisting.

## Milestones

1. **✅ Local multi-tab jam** — rooms, presence, step toggles, transport sync, snapshot save/load + share URLs, WAV export via `OfflineAudioContext` render. *(This scaffold.)*
2. **Velocity & accents** — per-step velocity editing (the `velocity.set` message and `velocities` array already exist; add shift-click or a velocity row to the grid).
3. **Sample tracks** — replace synthesized drums with user-uploaded samples (preload `AudioBuffer`s, keep the same `trigger` call sites).
4. **Stems export** — per-track WAV bounce: `renderWav` already takes a pattern; filter tracks and render each in isolation, then zip or serve individually.
5. **Tighter sync** — scheduled future start times + ping/pong RTT averaging in `clockSync.ts` for sub-10ms alignment.
6. **Persistence & auth** — swap `MemoryStore` for a real store; add user accounts/room ownership if rooms outlive sessions.

## Known MVP limits

- Single-origin only (WS proxy handles dev; production needs same-host serving or CORS + wss).
- No room passwords/private rooms; room ids are unguessable but not authenticated.
- Snapshots are in-memory — they vanish on server restart until a real store is wired in.
- Automation is per-track/per-param only (no per-step envelope drawing beyond points).