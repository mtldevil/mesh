# MESH — Make Every Speaker Harmonize

A multi-device synced music party room. A host starts a room by listening to
the music around them (identified with AudD) or by searching for a song.
Everyone else joins as a speaker — by tapping an active room, typing its
shortcode, opening its share link, scanning its QR code, or listening to the
room audio — and every device plays the same song in sync. Full songs stream
through a visible YouTube embed when an embeddable match is found, through
Audius when that catalogue has the track, and only then fall back to a
30-second preview. A shared playlist auto-advances, the host controls it, and
a TV/display mode turns any big screen into the room's visual host.

## What it does

- **Lobby / active-room discovery** — live rooms sorted with playing rooms
  first, showing artwork, current song and source, host, active/total speakers,
  queue size, status (live / quiet / ended X minutes ago), Join and Share
  actions, plus search by room, host, code, song, or artist. Recently played
  history and a random anonymous nickname (emoji + adverb + cute word, e.g.
  🌴happy_bunny) are included.
- **Host start, two ways** — *Listen*: the browser records ~7 seconds of mic
  audio, the server sends it to AudD, and the match (artwork, title, artist,
  and the second in the song where it was heard) is shown before you tap PLAY.
  *Search*: search the iTunes catalogue for metadata, paste a YouTube link, or
  pick a song and let MESH resolve a full-song source before starting as
  speaker one.
- **Full-song sources** — MESH prefers an embeddable YouTube match (official
  audio/video and artist/Topic channels score highest; covers, karaoke,
  remixes, live versions, and duration mismatches are penalized), then a strong
  Audius match, then the iTunes/Spotify preview. If a YouTube video cannot be
  embedded or is region-blocked on a device, the room automatically tries the
  next matching source without resetting the shared position.
- **Joining** — tap an active room, type or paste its 6-letter code/invite
  link, scan the QR code, open `/r/CODE`, or listen to the room audio and jump
  in at the matching moment. QR codes and share links open the exact functional
  room in any browser and join automatically; no MESH account, app install, or
  prior visit is required. Browsers may require one tap before unmuting sound,
  so a direct join shows a clear “Tap for sound” control while the room is
  already synced.
- **Sharing** — native device share sheet when available, copy link/code,
  enlargeable QR code, QR download, and rich link previews with the room name,
  code, and current song. Set `PUBLIC_BASE_URL` so QR codes always encode the
  canonical public room URL.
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
5. The server advances the queue when the full song ends, or after 30 seconds
   when only a preview fallback is available. The host's YouTube player also
   reports the real end of the video, guarded by track/start time so a stale
   event cannot skip the next song.
6. Joining by listening uses AudD's `timecode`: the second in the song where
   the sample was heard. For a full-song source, the shared clock starts at
   that offset; for a preview excerpt, playback starts at zero because the
   excerpt's position in the song is unknown.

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
6. After the first deploy, add `PUBLIC_BASE_URL` with the service's public URL
   (for example `https://mesh-xxxx.onrender.com`, with no trailing path). This
   is the base used inside every QR code and share link.
7. Optional but recommended: add `YOUTUBE_API_KEY` (YouTube Data API v3) for
   the most reliable full-song matching. Without it, MESH uses a best-effort
   YouTube search resolver and then Audius/preview fallbacks.
8. Click **Deploy**. Anyone with the public link can create and join rooms;
   anyone scanning a room QR lands directly in that room at `/r/CODE`.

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

## Full-song source configuration

| Variable | Purpose |
| --- | --- |
| `PUBLIC_BASE_URL` | Canonical public base URL encoded into QR/share links |
| `YOUTUBE_API_KEY` | Optional YouTube Data API v3 key for official search + embeddable/duration checks |
| `AUDIUS_APP_NAME` | Optional public Audius app identifier (default `MESH`) |

The YouTube player is intentionally visible in a persistent dock, including
in display mode, rather than hidden as audio-only playback. Switching between
room and display views does not reload the embed.

## API

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Liveness check, incl. whether AudD is configured |
| `GET /api/time` | Server time, for sync offset estimation |
| `GET /r/:code` | Direct QR/share landing page that auto-joins the room |
| `GET /api/rooms` | Active-room directory with song, host, presence, queue, and share URL |
| `POST /api/rooms` | Create a room (you become host, room is named after you) |
| `POST /api/rooms/:code/join` | Join or resume a room member without duplicating them |
| `POST /api/rooms/:code/heartbeat` | Refresh member presence |
| `GET /api/rooms/:code` | Full room state (members, queue, now playing, share URL, server time) |
| `POST /api/rooms/:code/queue` | Add a track (any member) |
| `DELETE /api/rooms/:code/queue/:id` | Remove a queued track (host) |
| `POST /api/rooms/:code/queue/reorder` | Reorder the queue (host) |
| `POST /api/rooms/:code/play|pause|resume|skip` | Playback control (host) |
| `POST /api/rooms/:code/ended` | Host reports the real end of a YouTube song |
| `POST /api/rooms/:code/source-failed` | Replace an unplayable YouTube source at the same position |
| `POST /api/rooms/:code/delegate` | Hand host rights to a member (host) |
| `POST /api/rooms/:code/remove-member` | Remove a member (host) |
| `POST /api/rooms/:code/end` | End the room (host) |
| `GET /api/rooms/:code/history` | This room's play history |
| `GET /api/history` | Recent plays across rooms |
| `GET /api/search?q=` | iTunes catalogue search, or a direct YouTube URL |
| `POST /api/resolve-track` | Resolve YouTube → Audius → preview for a track |
| `POST /api/resolve-url` | Resolve a direct YouTube URL into a playable track |
| `POST /api/rooms/match` | Find a live room playing a recognized track |
| `POST /api/recognize` | Upload a mic clip, get an AudD match (or a graceful no-match) |
| `WS /ws?room=CODE&member=ID` | Live room state pushes |

## Honest limits

- **Full songs depend on source availability.** YouTube matching is best when
  `YOUTUBE_API_KEY` is configured. Without a key, the search resolver is
  best-effort and YouTube may occasionally block or change its search page.
  Some videos disable embedding or are region-restricted; MESH then tries
  another match, Audius, and finally a 30-second preview. YouTube embeds may
  show ads and must remain visible. Audius is an independent catalogue, so it
  will not have most mainstream recordings. Spotify/Apple Music full playback
  would still need those accounts and playback SDKs.
- **Autoplay sound.** A QR scan can open and join the room immediately, and a
  YouTube embed can start muted, but browsers generally require a user tap
  before unmuted audio. MESH shows that tap clearly instead of pretending the
  device is already audible.
- **AudD quota.** New AudD accounts get 300 free recognitions (usable
  within 14 days of signup), then $5/month for 1,000. Every listen costs
  one recognition.
- **Render free tier sleeps.** After 15 idle minutes the service spins
  down; the next visitor waits ~1 minute for it to wake, and live rooms
  end. History is stored in SQLite on the service disk, which Render's
  free tier wipes on redeploys and restarts.
- **Mic clips.** The browser captures PCM and uploads a 16 kHz mono WAV,
  which AudD accepts reliably. If a clip fails to identify, the app says so
  and offers search instead — it never pretends a match.
- **Sync precision.** The shared-clock design keeps devices within a
  fraction of a second on a normal network. It is not sample-accurate:
  Bluetooth speaker latency and browser audio scheduling vary by device.
