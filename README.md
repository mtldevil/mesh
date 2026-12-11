# MESH — Make Every Speaker Harmonize

A multi-device synced music party room. A host starts a room by listening to
the music around them (identified with AudD) or by searching for a song.
Everyone else joins as a speaker — by tapping the room, typing its shortcode,
scanning its QR code, or listening to the room audio — and every device plays
the same song in sync. A shared playlist auto-advances, the host controls it,
and a TV/display mode turns any big screen into the room's visual host.

## What it does

- **Lobby** — live rooms with speaker counts and status (live / quiet / ended
  X minutes ago), recently played history, and a random anonymous nickname for
  you (emoji + adverb + cute word, e.g. 🌴happy_bunny).
- **Host start, two ways** — *Listen*: the browser records ~7 seconds of mic
  audio, the server sends it to AudD, and the match (artwork, title, artist,
  and the second in the song where it was heard) is shown before you tap PLAY.
  *Search*: search the iTunes catalogue and start any song as speaker one.
- **Joining** — tap a room, type its 6-letter code, scan the QR code, open a
  `/?room=CODE` link, or listen to the room audio and jump in at the matching
  moment.
- **Synced playback** — every device plays the same track at the same time
  (see *How sync works* below), with drift correction and per-device
  fine-sync nudges.
- **Playlist** — anyone can add songs; they play consecutively and re-sync.
  Only the host can reorder, remove, pause, resume, or skip tracks. The host
  can delegate host rights to another member or remove members. If the host
  leaves, the longest-standing member is promoted automatically.
- **History** — every song played while a room is active is recorded with
  date, time, song, and room name, and is viewable in the lobby and the room.
- **TV / display mode** — opt-in manual mode for a device with no mic
  (desktop, smart TV): a music-reacting visualizer, a minimalist play bar,
  persistent on-screen QR code and room code, a live member panel, prominent
  album art, and preset themes (Neon, Sunset, Midnight, Forest) and layouts
  (Stage, Split, Minimal).

## How sync works

1. The server is the clock. Clients estimate their offset from server time
   (`GET /api/time`, median of 5 samples, re-estimated every 30 seconds).
2. When a track starts, the server records `startedAt` (a server timestamp)
   and broadcasts it over WebSocket to every device in the room (polling
   every 3 seconds is the fallback if WebSocket drops).
3. Each client computes its expected position as
   `(serverNow - startedAt)` and seeks the audio element there, so all
   devices start together regardless of network lag.
4. Every second, each client compares its audio position with the expected
   position. A gap under 0.6 s gets a gentle playback-rate nudge (0.97x /
   1.03x); a bigger gap snaps to the expected position.
5. The server advances the queue when a track's 30-second preview ends.
6. Joining by listening uses AudD's `timecode`: the second in the song where
   the sample was heard. The room is matched by title/artist, and the new
   device joins the shared clock at the right moment.

## Run locally

```bash
npm install
cp .env.example .env   # then put your AudD token in .env
npm start
```

Open http://localhost:3000. The server stores rooms, queue, and history in
`data/mesh.db` (SQLite), so they survive a restart.

## Deploy to Render (primary target, free)

Render's free web service runs a persistent Node server with WebSocket
support. It spins down after 15 minutes without traffic and takes about a
minute to wake on the next visit. Rooms are stored in SQLite, so on the free
tier a restart or spin-down ends live rooms and history is kept only while
the service is up — see *Honest limits*.

1. Push this repo to GitHub.
2. Create a free account at https://render.com and click **New + → Web Service**.
3. Connect the GitHub repo. Render detects Node automatically.
   (Or use the Blueprint: **New + → Blueprint**, point it at the repo, and
   `render.yaml` creates the service for you.)
4. Settings: **Build Command** `npm install`, **Start Command** `npm start`.
   The service listens on `0.0.0.0:$PORT`, which Render sets for you.
5. In **Environment**, add `AUDD_API_TOKEN` with your token from
   https://dashboard.audd.io. Never put the token in the repo.
6. Click **Deploy**. When it is live, open the `https://mesh-xxxx.onrender.com`
   URL — anyone with the link can create and join rooms.

To keep rooms alive around the clock, upgrade the service to the Starter
plan ($7/month at the time of writing), which never sleeps and keeps its
disk. No code changes are needed.

## Other hosts

- **Railway** — works with the included `Dockerfile` (or native Node
  detection). New accounts get a $5 trial, then usage-based billing from
  about $5/month for an always-on service.
- **Fly.io** — works with the `Dockerfile` via `fly launch`. Billed per
  second from about $2.19/month for the smallest machine.
- **Vercel / Netlify** — **not suitable** for this app. They run short-lived
  serverless functions, not a persistent Node server, so they cannot hold
  WebSocket connections or shared room state. A static export of MESH would
  let each visitor play alone, but rooms would never sync between people.
  That is why there is no `vercel.json` here.

## Where the AudD token goes

The token lives only in the `AUDD_API_TOKEN` environment variable, set in the
hosting dashboard (Render → Environment) or in a local `.env` file that is
never committed. The browser never sees it: all recognition goes through
`POST /api/recognize` on the server, which calls `https://api.audd.io/`.
If the variable is missing, the app still works — recognition answers
"not configured" and users search instead.

## API

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Liveness check, incl. whether AudD is configured |
| `GET /api/time` | Server time, for sync offset estimation |
| `GET /api/rooms` | Room directory with status and speaker counts |
| `POST /api/rooms` | Create a room (you become host, room is named after you) |
| `POST /api/rooms/:code/join` | Join a room |
| `GET /api/rooms/:code` | Full room state (members, queue, now playing, server time) |
| `POST /api/rooms/:code/queue` | Add a track (any member) |
| `DELETE /api/rooms/:code/queue/:id` | Remove a queued track (host) |
| `POST /api/rooms/:code/queue/reorder` | Reorder the queue (host) |
| `POST /api/rooms/:code/play|pause|resume|skip` | Playback control (host) |
| `POST /api/rooms/:code/delegate` | Hand host rights to a member (host) |
| `POST /api/rooms/:code/remove-member` | Remove a member (host) |
| `POST /api/rooms/:code/end` | End the room (host) |
| `GET /api/rooms/:code/history` | This room's play history |
| `GET /api/history` | Recent plays across rooms |
| `GET /api/search?q=` | iTunes catalogue search (real songs, artwork, previews) |
| `POST /api/rooms/match` | Find a live room playing a recognized track |
| `POST /api/recognize` | Upload a mic clip, get an AudD match (or a graceful no-match) |
| `WS /ws?room=CODE&member=ID` | Live room state pushes |

## Honest limits

- **30-second previews.** Tracks stream as iTunes 30-second previews.
  There is no full-track playback in the web app; full songs link out to
  Apple Music. Playing full tracks from Spotify, Apple Music, or YouTube
  Music would need those accounts and their playback SDKs.
- **AudD quota.** New AudD accounts get 300 free recognitions (usable
  within 14 days of signup), then $5/month for 1,000. Every listen costs
  one recognition.
- **Render free tier sleeps.** After 15 idle minutes the service spins
  down; the next visitor waits ~1 minute for it to wake, and live rooms
  end. History is stored in SQLite on the service disk, which Render's
  free tier wipes on redeploys and restarts.
- **Mic clips.** The browser records WebM/Opus, which AudD transcodes
  server-side. If a clip fails to identify, the app says so and offers
  search instead — it never pretends a match.
- **Sync precision.** The shared-clock design keeps devices within a
  fraction of a second on a normal network. It is not sample-accurate:
  Bluetooth speaker latency and browser audio scheduling vary by device.
