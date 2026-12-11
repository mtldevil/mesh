#!/usr/bin/env node
// MESH server: Express + WebSocket + SQLite.
// One service serves the frontend, the room API, the shared room clock used
// for sync, and the AudD recognition proxy. The AudD token is read from the
// AUDD_API_TOKEN environment variable only and is never sent to a browser.
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");
const { WebSocketServer } = require("ws");
const { DatabaseSync } = require("node:sqlite");
const { fetch: undiciFetch, ProxyAgent, FormData: UndiciFormData } = require("undici");

// External calls (iTunes catalogue, AudD) go through the egress proxy when
// one is configured (HTTPS_PROXY), which sandboxed and corporate networks
// need. Hosts like Render set no proxy, so this is a plain fetch there.
// All external calls use the npm undici fetch, FormData and Blob together:
// mixing the built-in fetch with a dispatcher or body from another undici
// copy fails, and AudD receives an empty body.
const PROXY_URL = process.env.HTTPS_PROXY || process.env.https_proxy
  || process.env.HTTP_PROXY || process.env.http_proxy || "";
const proxyDispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : null;
function externalFetch(url, opts = {}) {
  if (proxyDispatcher) return undiciFetch(url, { ...opts, dispatcher: proxyDispatcher });
  return undiciFetch(url, opts);
}

const PORT = parseInt(process.env.PORT || "3000", 10);
const AUDD_TOKEN = (process.env.AUDD_API_TOKEN || "").trim();
const DATA_DIR = process.env.MESH_DATA_DIR || path.join(__dirname, "data");
const PREVIEW_MS = 30000; // iTunes previews are 30 seconds long.

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "mesh.db"));

db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  host_id TEXT,
  status TEXT NOT NULL DEFAULT 'live',
  now_playing TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  nickname TEXT NOT NULL,
  is_host INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  track TEXT NOT NULL,
  added_by TEXT,
  added_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  room_name TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id);
CREATE INDEX IF NOT EXISTS idx_queue_room ON queue(room_id, position);
CREATE INDEX IF NOT EXISTS idx_history_time ON history(played_at DESC);
`);

// ---- small helpers -------------------------------------------------------
function uid() { return crypto.randomBytes(12).toString("hex"); }
function token() { return crypto.randomBytes(16).toString("hex"); }
function now() { return Date.now(); }

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function roomCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

const EMOJIS = ["🌴","🎃","🍍","🦄","🐼","🦊","🐸","🍕","🌈","⚡","🍩","🦉","🐙","🌙","🔥","🍓","🐢","🎸","🚀","🧁","🦖","🍉","🐝","🎈"];
const ADVERBS = ["happy","spooky","tropical","sleepy","groovy","cosmic","salty","fuzzy","lucky","wobbly","silent","electric","mellow","zesty","dreamy","funky","bouncy","velvet","snappy","cloudy","sneaky","jolly","peppy","dizzy"];
const CUTE = ["bunny","ninja","wizard","panda","otter","taco","pickle","muffin","rocket","llama","donut","penguin","tiger","cookie","waffle","bubble","mango","pixel","noodle","marshmallow","kitten","badger","sushi","comet"];
function genNickname() {
  const pick = (a) => a[crypto.randomInt(a.length)];
  return `${pick(EMOJIS)}${pick(ADVERBS)}_${pick(CUTE)}`;
}
function cleanNickname(n) {
  if (typeof n !== "string") return null;
  const t = n.trim().slice(0, 40);
  return /^[\p{Extended_Pictographic}\p{Emoji_Presentation}]+[a-z]+_[a-z]+$/u.test(t) ? t : null;
}
function parseTimecode(tc) {
  if (!tc || typeof tc !== "string") return null;
  const m = tc.match(/^(\d+):(\d{2})$/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// ---- room state ----------------------------------------------------------
function getRoom(code) {
  const row = db.prepare("SELECT * FROM rooms WHERE code = ?").get(code.toUpperCase());
  if (!row) return null;
  row.now_playing = row.now_playing ? JSON.parse(row.now_playing) : null;
  return row;
}
function membersOf(roomId) {
  return db.prepare("SELECT id, nickname, is_host, joined_at FROM members WHERE room_id = ? ORDER BY joined_at ASC").all(roomId)
    .map((m) => ({ id: m.id, nickname: m.nickname, isHost: !!m.is_host, joinedAt: m.joined_at }));
}
function queueOf(roomId) {
  return db.prepare("SELECT id, track, added_by, added_at FROM queue WHERE room_id = ? ORDER BY position ASC").all(roomId)
    .map((q) => ({ id: q.id, track: JSON.parse(q.track), addedBy: q.added_by, addedAt: q.added_at }));
}
function roomState(code) {
  const room = getRoom(code);
  if (!room) return null;
  return {
    id: room.id,
    code: room.code,
    name: room.name,
    status: room.status,
    hostId: room.host_id,
    members: membersOf(room.id),
    queue: queueOf(room.id),
    nowPlaying: room.now_playing,
    createdAt: room.created_at,
    endedAt: room.ended_at,
    serverTime: now(),
  };
}
function touchRoom(room) {
  db.prepare("UPDATE rooms SET updated_at = ? WHERE id = ?").run(now(), room.id);
}
function saveNowPlaying(room, np) {
  db.prepare("UPDATE rooms SET now_playing = ?, updated_at = ? WHERE id = ?")
    .run(np ? JSON.stringify(np) : null, now(), room.id);
}
function recordHistory(room, track) {
  db.prepare("INSERT INTO history (id, room_id, room_name, title, artist, played_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(uid(), room.id, room.name, track.title, track.artist, now());
}
function startTrack(room, track, opts = {}) {
  const np = {
    track,
    startedAt: now(),
    paused: false,
    pausedPos: 0,
    heardAt: opts.heardAt ?? null, // seconds into the song where it was heard (AudD timecode)
  };
  saveNowPlaying(room, np);
  recordHistory(room, track);
  return np;
}
function advanceRoom(room) {
  const q = queueOf(room.id);
  const current = room.now_playing;
  let next = null;
  if (current) {
    const idx = q.findIndex((item) => item.track.trackId === current.track.trackId);
    if (idx >= 0 && idx + 1 < q.length) next = q[idx + 1].track;
    else if (idx === -1 && q.length > 0) next = q[0].track;
  } else if (q.length > 0) {
    next = q[0].track;
  }
  if (next) {
    startTrack(room, next);
  } else {
    saveNowPlaying(room, null); // room goes quiet, queue exhausted
  }
  return roomState(room.code);
}

// ---- websocket fan-out ----------------------------------------------------
const socketsByRoom = new Map(); // code -> Set<ws>
function broadcast(code, payload) {
  const set = socketsByRoom.get(code);
  if (!set) return;
  const data = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === 1) ws.send(data);
  }
}
function broadcastState(code) {
  const state = roomState(code);
  if (state) broadcast(code, { type: "state", room: state });
}

// ---- app ------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.get("/api/health", (req, res) => res.json({ ok: true, time: now(), audd: !!AUDD_TOKEN }));
app.get("/api/time", (req, res) => res.json({ serverTime: now() }));

function publicRoomSummary(row) {
  const count = db.prepare("SELECT COUNT(*) AS n FROM members WHERE room_id = ?").get(row.id).n;
  return {
    code: row.code,
    name: row.name,
    status: row.status,
    memberCount: count,
    hasNowPlaying: !!row.now_playing,
    createdAt: row.created_at,
    endedAt: row.ended_at,
  };
}
app.get("/api/rooms", (req, res) => {
  const rows = db.prepare("SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 50").all();
  res.json({ rooms: rows.map(publicRoomSummary) });
});

// Match a recognized track to a live room that is playing it (join by listening).
app.post("/api/rooms/match", (req, res) => {
  const { title, artist, trackId } = req.body || {};
  if (!title && !trackId) return res.status(400).json({ ok: false, reason: "missing_track" });
  const rows = db.prepare("SELECT * FROM rooms WHERE status = 'live' AND now_playing IS NOT NULL ORDER BY updated_at DESC").all();
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const row of rows) {
    const np = JSON.parse(row.now_playing);
    const t = np.track;
    if (trackId && t.trackId && String(t.trackId) === String(trackId)) return res.json({ ok: true, code: row.code });
    if (title && norm(t.title) === norm(title) && (!artist || norm(t.artist) === norm(artist))) {
      return res.json({ ok: true, code: row.code });
    }
  }
  res.json({ ok: false, reason: "no_room_playing_track" });
});

function memberFromRequest(req, room) {
  const t = req.headers["x-member-token"] || req.body?.token || req.query?.token;
  if (!t) return null;
  return db.prepare("SELECT * FROM members WHERE room_id = ? AND token = ?").get(room.id, t) || null;
}

app.post("/api/rooms", (req, res) => {
  const nickname = cleanNickname(req.body?.nickname) || genNickname();
  const code = roomCode();
  const roomId = uid();
  const memberId = uid();
  const memberToken = token();
  db.prepare("INSERT INTO rooms (id, code, name, host_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'live', ?, ?)")
    .run(roomId, code, nickname, memberId, now(), now());
  db.prepare("INSERT INTO members (id, room_id, nickname, is_host, token, joined_at, last_seen) VALUES (?, ?, ?, 1, ?, ?, ?)")
    .run(memberId, roomId, nickname, memberToken, now(), now());
  res.status(201).json({ room: roomState(code), member: { id: memberId, nickname, isHost: true, token: memberToken } });
});

app.get("/api/rooms/:code", (req, res) => {
  const state = roomState(req.params.code);
  if (!state) return res.status(404).json({ ok: false, reason: "room_not_found" });
  res.json({ room: state });
});

app.post("/api/rooms/:code/join", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  if (room.status === "ended") return res.status(410).json({ ok: false, reason: "room_ended" });
  const nickname = cleanNickname(req.body?.nickname) || genNickname();
  const memberId = uid();
  const memberToken = token();
  db.prepare("INSERT INTO members (id, room_id, nickname, is_host, token, joined_at, last_seen) VALUES (?, ?, ?, 0, ?, ?, ?)")
    .run(memberId, room.id, nickname, memberToken, now(), now());
  touchRoom(room);
  broadcastState(room.code);
  res.status(201).json({ room: roomState(room.code), member: { id: memberId, nickname, isHost: false, token: memberToken } });
});

app.post("/api/rooms/:code/leave", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  db.prepare("DELETE FROM members WHERE id = ?").run(member.id);
  const remaining = membersOf(room.id);
  if (member.is_host && remaining.length > 0) {
    // Host left: promote the longest-standing member.
    const next = remaining[0];
    db.prepare("UPDATE members SET is_host = 1 WHERE id = ?").run(next.id);
    db.prepare("UPDATE rooms SET host_id = ? WHERE id = ?").run(next.id, room.id);
  }
  if (remaining.length === 0) saveNowPlaying(room, null);
  touchRoom(room);
  broadcast(room.code, { type: "member_removed", memberId: member.id });
  broadcastState(room.code);
  res.json({ ok: true });
});

function requireHost(req, res, next) {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  if (!member.is_host) return res.status(403).json({ ok: false, reason: "host_only" });
  req.room = room; req.member = member;
  next();
}

app.post("/api/rooms/:code/queue", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  if (room.status === "ended") return res.status(410).json({ ok: false, reason: "room_ended" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  const track = req.body?.track;
  if (!track || !track.title || !track.previewUrl) return res.status(400).json({ ok: false, reason: "invalid_track" });
  const pos = (db.prepare("SELECT MAX(position) AS m FROM queue WHERE room_id = ?").get(room.id).m ?? -1) + 1;
  const itemId = uid();
  db.prepare("INSERT INTO queue (id, room_id, position, track, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(itemId, room.id, pos, JSON.stringify(track), member.id, now());
  touchRoom(room);
  broadcastState(room.code);
  res.status(201).json({ ok: true, itemId });
});

app.delete("/api/rooms/:code/queue/:itemId", requireHost, (req, res) => {
  db.prepare("DELETE FROM queue WHERE id = ? AND room_id = ?").run(req.params.itemId, req.room.id);
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.post("/api/rooms/:code/queue/reorder", requireHost, (req, res) => {
  const order = req.body?.order;
  if (!Array.isArray(order)) return res.status(400).json({ ok: false, reason: "invalid_order" });
  order.forEach((id, i) => {
    db.prepare("UPDATE queue SET position = ? WHERE id = ? AND room_id = ?").run(i, id, req.room.id);
  });
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.post("/api/rooms/:code/play", requireHost, (req, res) => {
  const track = req.body?.track;
  if (!track || !track.title || !track.previewUrl) return res.status(400).json({ ok: false, reason: "invalid_track" });
  const q = queueOf(req.room.id);
  if (!q.some((item) => item.track.trackId === track.trackId)) {
    const maxPos = db.prepare("SELECT MAX(position) AS m FROM queue WHERE room_id = ?").get(req.room.id).m ?? -1;
    db.prepare("INSERT INTO queue (id, room_id, position, track, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(uid(), req.room.id, maxPos + 1, JSON.stringify(track), req.member.id, now());
  }
  startTrack(req.room, track, { heardAt: req.body?.heardAt ?? null });
  broadcastState(req.room.code);
  res.json({ ok: true, room: roomState(req.room.code) });
});

app.post("/api/rooms/:code/pause", requireHost, (req, res) => {
  const np = req.room.now_playing;
  if (np && !np.paused) {
    np.pausedPos = Math.min((now() - np.startedAt) / 1000, PREVIEW_MS / 1000);
    np.paused = true;
    saveNowPlaying(req.room, np);
    broadcastState(req.room.code);
  }
  res.json({ ok: true });
});

app.post("/api/rooms/:code/resume", requireHost, (req, res) => {
  const np = req.room.now_playing;
  if (np && np.paused) {
    np.startedAt = now() - np.pausedPos * 1000;
    np.paused = false;
    saveNowPlaying(req.room, np);
    broadcastState(req.room.code);
  }
  res.json({ ok: true });
});

app.post("/api/rooms/:code/skip", requireHost, (req, res) => {
  advanceRoom(req.room);
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.post("/api/rooms/:code/delegate", requireHost, (req, res) => {
  const target = db.prepare("SELECT * FROM members WHERE id = ? AND room_id = ?").get(req.body?.memberId, req.room.id);
  if (!target) return res.status(404).json({ ok: false, reason: "member_not_found" });
  db.prepare("UPDATE members SET is_host = 0 WHERE room_id = ?").run(req.room.id);
  db.prepare("UPDATE members SET is_host = 1 WHERE id = ?").run(target.id);
  db.prepare("UPDATE rooms SET host_id = ? WHERE id = ?").run(target.id, req.room.id);
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.post("/api/rooms/:code/remove-member", requireHost, (req, res) => {
  const target = db.prepare("SELECT * FROM members WHERE id = ? AND room_id = ?").get(req.body?.memberId, req.room.id);
  if (!target) return res.status(404).json({ ok: false, reason: "member_not_found" });
  if (target.id === req.member.id) return res.status(400).json({ ok: false, reason: "cannot_remove_self" });
  db.prepare("DELETE FROM members WHERE id = ?").run(target.id);
  broadcast(req.room.code, { type: "member_removed", memberId: target.id });
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.post("/api/rooms/:code/end", requireHost, (req, res) => {
  db.prepare("UPDATE rooms SET status = 'ended', ended_at = ?, now_playing = NULL, updated_at = ? WHERE id = ?")
    .run(now(), now(), req.room.id);
  broadcastState(req.room.code);
  res.json({ ok: true });
});

app.get("/api/rooms/:code/history", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  const rows = db.prepare("SELECT title, artist, played_at FROM history WHERE room_id = ? ORDER BY played_at DESC LIMIT 100").all(room.id);
  res.json({ history: rows.map((r) => ({ title: r.title, artist: r.artist, playedAt: r.played_at })) });
});

app.get("/api/history", (req, res) => {
  const rows = db.prepare("SELECT room_name, title, artist, played_at FROM history ORDER BY played_at DESC LIMIT 50").all();
  res.json({ history: rows.map((r) => ({ room: r.room_name, title: r.title, artist: r.artist, playedAt: r.played_at })) });
});

// ---- catalogue search (iTunes, no auth) -----------------------------------
app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=25`;
    const r = await externalFetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return res.status(502).json({ ok: false, reason: "catalogue_error" });
    const data = await r.json();
    const tracks = (data.results || []).filter((t) => t.previewUrl).map((t) => ({
      trackId: String(t.trackId),
      title: t.trackName,
      artist: t.artistName,
      album: t.collectionName || "",
      artwork: (t.artworkUrl100 || "").replace("100x100bb.jpg", "600x600bb.jpg"),
      previewUrl: t.previewUrl,
      durationMs: t.trackTimeMillis || 0,
      trackUrl: t.trackViewUrl || "",
      isPreview: true,
    }));
    res.json({ tracks });
  } catch (e) {
    res.status(502).json({ ok: false, reason: "catalogue_error" });
  }
});

// ---- AudD recognition (server side only; token never reaches the browser) --
app.post("/api/recognize", upload.single("file"), async (req, res) => {
  if (!AUDD_TOKEN) return res.json({ ok: false, reason: "not_configured" });
  try {
    const form = new UndiciFormData();
    form.append("api_token", AUDD_TOKEN);
    form.append("return", "apple_music,spotify");
    if (req.file) {
      form.append("file", new Blob([req.file.buffer], { type: req.file.mimetype || "audio/webm" }), req.file.originalname || "clip.webm");
    } else if (req.body?.url) {
      form.append("url", String(req.body.url));
    } else {
      return res.status(400).json({ ok: false, reason: "no_audio" });
    }
    const r = await externalFetch("https://api.audd.io/", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    const data = await r.json();
    if (data.status !== "success") {
      return res.json({ ok: false, reason: "recognition_error", detail: data.error?.error_message || "AudD error" });
    }
    const result = data.result;
    if (!result) return res.json({ ok: false, reason: "no_match" });
    const artworkRaw = result.apple_music?.artwork?.url || "";
    const match = {
      artist: result.artist,
      title: result.title,
      album: result.album || "",
      artwork: artworkRaw.replace("{w}x{h}", "600x600"),
      timecode: result.timecode || null,
      timecodeSeconds: parseTimecode(result.timecode),
      songLink: result.song_link || "",
      appleMusicUrl: result.apple_music?.url || "",
      spotifyUrl: result.spotify?.external_urls?.spotify || "",
      previewUrl: result.apple_music?.previews?.[0]?.url || result.spotify?.preview_url || "",
    };
    res.json({ ok: true, match });
  } catch (e) {
    res.json({ ok: false, reason: "recognition_error", detail: String(e.message || e).slice(0, 200) });
  }
});

// ---- playback tick: advance the queue when a 30s preview ends --------------
setInterval(() => {
  try {
    const rooms = db.prepare("SELECT * FROM rooms WHERE status = 'live' AND now_playing IS NOT NULL").all();
    for (const row of rooms) {
      const np = JSON.parse(row.now_playing);
      if (np.paused) continue;
      if (now() - np.startedAt >= PREVIEW_MS) {
        row.now_playing = np;
        advanceRoom(row);
        broadcastState(row.code);
      }
    }
    // End rooms that have been empty and quiet for over 30 minutes.
    const stale = db.prepare("SELECT * FROM rooms WHERE status = 'live' AND updated_at < ?").all(now() - 30 * 60 * 1000);
    for (const row of stale) {
      const count = db.prepare("SELECT COUNT(*) AS n FROM members WHERE room_id = ?").get(row.id).n;
      if (count === 0) {
        db.prepare("UPDATE rooms SET status = 'ended', ended_at = ?, now_playing = NULL WHERE id = ?").run(now(), row.id);
        broadcastState(row.code);
      }
    }
  } catch (e) {
    console.error("tick error", e);
  }
}, 1000);

// ---- http + websocket ------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const params = new URL(req.url, "http://localhost").searchParams;
  const code = (params.get("room") || "").toUpperCase();
  const memberId = params.get("member") || "";
  if (!code || !getRoom(code)) { ws.close(1008, "unknown room"); return; }
  if (!socketsByRoom.has(code)) socketsByRoom.set(code, new Set());
  socketsByRoom.get(code).add(ws);
  db.prepare("UPDATE members SET last_seen = ? WHERE id = ?").run(now(), memberId);
  const state = roomState(code);
  if (state) ws.send(JSON.stringify({ type: "state", room: state }));
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong", serverTime: now() }));
    } catch { /* ignore */ }
  });
  ws.on("close", () => {
    const set = socketsByRoom.get(code);
    if (set) { set.delete(ws); if (set.size === 0) socketsByRoom.delete(code); }
  });
});

// Recover from a restart: keep live rooms and their queues, clear playback
// positions (the host can press play again).
db.prepare("UPDATE rooms SET now_playing = NULL WHERE status = 'live'").run();
const old = db.prepare("UPDATE rooms SET status = 'ended', ended_at = ? WHERE status = 'live' AND updated_at < ?").run(now(), now() - 10 * 60 * 1000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MESH listening on port ${PORT} (AudD ${AUDD_TOKEN ? "configured" : "NOT configured — set AUDD_API_TOKEN"})`);
});
