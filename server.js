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
  let host = "";
  try { host = new URL(url).hostname; } catch { /* fetch will report it */ }
  const isLocal = ["localhost", "127.0.0.1", "::1"].includes(host);
  if (proxyDispatcher && !isLocal) return undiciFetch(url, { ...opts, dispatcher: proxyDispatcher });
  return undiciFetch(url, opts);
}

const PORT = parseInt(process.env.PORT || "3000", 10);
const AUDD_TOKEN = (process.env.AUDD_API_TOKEN || "").trim();
const DATA_DIR = process.env.MESH_DATA_DIR || path.join(__dirname, "data");
const PREVIEW_MS = 30000; // Fallback iTunes/Spotify previews are 30 seconds long.
const PUBLIC_BASE_URL = normalizeBaseUrl(process.env.PUBLIC_BASE_URL || process.env.MESH_PUBLIC_URL || "");
const YOUTUBE_API_KEY = (process.env.YOUTUBE_API_KEY || "").trim();
const YOUTUBE_SEARCH_BASE_URL = (process.env.YOUTUBE_SEARCH_BASE_URL || "https://www.youtube.com").replace(/\/$/, "");
const YOUTUBE_OEMBED_BASE_URL = (process.env.YOUTUBE_OEMBED_BASE_URL || "https://www.youtube.com").replace(/\/$/, "");
const YOUTUBE_API_BASE_URL = (process.env.YOUTUBE_API_BASE_URL || "https://www.googleapis.com/youtube/v3").replace(/\/$/, "");
const AUDIUS_API_BASE = (process.env.AUDIUS_API_BASE || "https://api.audius.co/v1").replace(/\/$/, "");
const AUDIUS_APP_NAME = process.env.AUDIUS_APP_NAME || "MESH";
const ITUNES_SEARCH_BASE_URL = (process.env.ITUNES_SEARCH_BASE_URL || "https://itunes.apple.com").replace(/\/$/, "");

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


// ---- public links, track sources, and full-song resolution ----------------
function normalizeBaseUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    if (!["http:", "https:"].includes(u.protocol)) return "";
    u.pathname = u.pathname.replace(/\/+$/, "");
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch { return ""; }
}
function requestBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  if (!req) return "";
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return host ? `${proto}://${host}` : "";
}
function roomJoinPath(code) { return `/r/${encodeURIComponent(code)}`; }
function roomShareUrl(code, req) {
  const base = requestBaseUrl(req);
  return base ? `${base}${roomJoinPath(code)}` : roomJoinPath(code);
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
const INDEX_TEMPLATE = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
function serveIndex(req, res, code = "") {
  let title = "MESH — synced party rooms";
  let description = "Start or join a MESH room and play the same full song in sync on every device.";
  let image = "";
  const canonical = code ? roomShareUrl(code, req) : `${requestBaseUrl(req)}/`;
  if (code) {
    const room = getRoom(code);
    if (room && room.status === "live") {
      const np = room.now_playing;
      const song = np?.track ? ` Now playing ${np.track.title} by ${np.track.artist}.` : "";
      title = `Join ${room.name} on MESH`;
      description = `Tap to join room ${room.code} and become a synced speaker.${song}`;
      image = np?.track?.artwork || "";
    } else {
      title = `MESH room ${code}`;
      description = "This MESH room is no longer live. Open MESH to find an active room or start your own.";
    }
  }
  const meta = [
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="MESH">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}">` : "",
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
  ].filter(Boolean).join("\n");
  const html = INDEX_TEMPLATE
    .replace("<!--MESH_META-->", meta)
    .replace("<title>MESH — synced party rooms</title>", `<title>${escapeHtml(title)}</title>`);
  res.type("html").send(html);
}

function cleanText(value, max = 180) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function cleanUrl(value) {
  try {
    const u = new URL(String(value || ""));
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return "";
    return u.toString();
  } catch { return ""; }
}
function clampDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), 2 * 60 * 60 * 1000);
}
function parseYouTubeId(input) {
  if (!input) return "";
  const s = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, "");
    let id = "";
    if (host === "youtu.be") id = u.pathname.split("/").filter(Boolean)[0] || "";
    else if (host === "youtube.com" || host === "youtube-nocookie.com") {
      id = u.searchParams.get("v") || "";
      if (!id) {
        const parts = u.pathname.split("/").filter(Boolean);
        if (["embed", "shorts", "live", "v"].includes(parts[0])) id = parts[1] || "";
      }
    }
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : "";
  } catch { return ""; }
}
function normalizeYouTubeCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const videoId = parseYouTubeId(candidate.videoId || candidate.id || candidate.url || "");
  if (!videoId) return null;
  return {
    videoId,
    title: cleanText(candidate.title, 220),
    channel: cleanText(candidate.channel || candidate.author, 140),
    durationMs: clampDuration(candidate.durationMs),
    url: `https://www.youtube.com/watch?v=${videoId}`,
  };
}
function isAllowedAudiusStream(url) {
  try {
    const u = new URL(url);
    const configuredHost = new URL(AUDIUS_API_BASE).hostname;
    return u.hostname === configuredHost || u.hostname === "audius.co" || u.hostname.endsWith(".audius.co");
  } catch { return false; }
}
function normalizeTrack(input) {
  if (!input || typeof input !== "object") return null;
  const title = cleanText(input.title, 220);
  const artist = cleanText(input.artist, 180);
  if (!title) return null;
  const youtube = normalizeYouTubeCandidate(input.youtube)
    || normalizeYouTubeCandidate({ videoId: input.youtubeVideoId || input.videoId })
    || (input.source === "youtube" ? normalizeYouTubeCandidate({ url: input.trackUrl }) : null);
  const alternatives = Array.isArray(input.youtube?.alternatives)
    ? input.youtube.alternatives.map(normalizeYouTubeCandidate).filter(Boolean)
        .filter((c, i, arr) => c.videoId !== youtube?.videoId && arr.findIndex((x) => x.videoId === c.videoId) === i)
        .slice(0, 5)
    : [];
  if (youtube && alternatives.length) youtube.alternatives = alternatives;
  const audiusId = cleanText(input.audius?.id || input.audiusId, 80);
  let streamUrl = cleanUrl(input.streamUrl);
  if (streamUrl && !isAllowedAudiusStream(streamUrl)) streamUrl = "";
  if (!streamUrl && audiusId) {
    streamUrl = `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(audiusId)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
  }
  const previewUrl = cleanUrl(input.previewUrl);
  const source = youtube ? "youtube" : streamUrl ? "audius" : "preview";
  const durationMs = clampDuration(input.durationMs);
  let playbackDurationMs = clampDuration(input.playbackDurationMs);
  if (source === "youtube") playbackDurationMs = youtube.durationMs || playbackDurationMs || durationMs;
  else if (source === "audius") playbackDurationMs = clampDuration(input.audius?.durationMs) || playbackDurationMs || durationMs;
  else playbackDurationMs = PREVIEW_MS;
  const fallbackId = `${source}:${artist}-${title}`.toLowerCase().replace(/[^a-z0-9:-]+/g, "-").slice(0, 120);
  return {
    trackId: cleanText(input.trackId, 160) || fallbackId,
    title,
    artist,
    album: cleanText(input.album, 180),
    artwork: cleanUrl(input.artwork),
    previewUrl,
    streamUrl: source === "audius" ? streamUrl : "",
    durationMs,
    playbackDurationMs,
    trackUrl: cleanUrl(input.trackUrl) || youtube?.url || cleanUrl(input.audius?.url),
    source,
    isPreview: source === "preview",
    youtube: youtube || undefined,
    audius: audiusId ? {
      id: audiusId,
      title: cleanText(input.audius?.title, 220),
      artist: cleanText(input.audius?.artist, 180),
      durationMs: clampDuration(input.audius?.durationMs),
      url: cleanUrl(input.audius?.url),
    } : undefined,
    resolution: input.resolution && typeof input.resolution === "object" ? {
      status: cleanText(input.resolution.status, 40),
      reason: cleanText(input.resolution.reason, 160),
      checkedAt: Number(input.resolution.checkedAt) || undefined,
    } : undefined,
  };
}
function isPlayableTrack(track) {
  const t = normalizeTrack(track);
  return !!(t && (t.youtube?.videoId || t.streamUrl || t.previewUrl));
}
function trackDurationMs(track) {
  const t = normalizeTrack(track);
  if (!t) return PREVIEW_MS;
  if (t.playbackDurationMs > 0) return t.playbackDurationMs;
  if (t.source !== "preview" && t.durationMs > 0) return t.durationMs;
  return t.source === "youtube" ? 15 * 60 * 1000 : PREVIEW_MS;
}
function normWords(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
function overlapRatio(needle, haystack) {
  const words = [...new Set(normWords(needle).split(" ").filter((w) => w.length > 1))];
  if (!words.length) return 0;
  const hay = new Set(normWords(haystack).split(" "));
  return words.filter((w) => hay.has(w)).length / words.length;
}
function scoreCandidate(track, candidate) {
  const title = normWords(track.title);
  const artist = normWords(String(track.artist || "").split(/\s+(?:feat\.?|featuring|with)\s+/i)[0]);
  const candTitle = normWords(candidate.title);
  const channel = normWords(candidate.channel);
  let score = 0;
  if (title && candTitle.includes(title)) score += 45;
  else score += overlapRatio(track.title, candidate.title) * 38;
  if (artist && candTitle.includes(artist)) score += 24;
  if (artist && channel.includes(artist)) score += 30;
  else score += overlapRatio(track.artist, candidate.channel) * 18;
  if (/\bofficial (audio|video|music video)\b/.test(candTitle)) score += 12;
  if (channel.endsWith(" topic")) score += 16;
  const expected = track.durationMs || 0;
  const actual = candidate.durationMs || 0;
  if (expected && actual) {
    const diffSec = Math.abs(expected - actual) / 1000;
    if (diffSec <= 3) score += 20;
    else if (diffSec <= 8) score += 14;
    else if (diffSec <= 15) score += 7;
    else if (diffSec > 120) score -= 60;
    else if (diffSec > 45) score -= 25;
  }
  if (actual && actual < 60000 && expected > 90000) score -= 50;
  const badTerms = ["live", "cover", "karaoke", "instrumental", "remix", "sped up", "slowed", "nightcore", "reaction", "tutorial", "mashup", "tribute", "1 hour", "loop"];
  for (const term of badTerms) {
    if (candTitle.includes(term) && !title.includes(term)) score -= term === "live" ? 18 : 28;
  }
  return Math.round(score);
}
function parseLengthText(text) {
  const parts = String(text || "").trim().split(":").map((p) => parseInt(p, 10));
  if (!parts.length || parts.some((p) => !Number.isFinite(p))) return 0;
  return parts.reduce((acc, p) => acc * 60 + p, 0) * 1000;
}
function parseIsoDuration(value) {
  const m = String(value || "").match(/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (((+m[1] || 0) * 24 + (+m[2] || 0)) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000;
}
function textFromYouTubeRuns(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (value.simpleText) return value.simpleText;
  if (Array.isArray(value.runs)) return value.runs.map((r) => r.text || "").join("");
  return "";
}
function extractJsonAfter(html, marker) {
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = html.indexOf("{", markerIndex);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}
function collectYouTubeCandidates(node, out = [], seen = new Set()) {
  if (!node || typeof node !== "object" || out.length >= 30) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectYouTubeCandidates(item, out, seen);
    return out;
  }
  const renderer = node.videoRenderer || node.compactVideoRenderer;
  if (renderer?.videoId && !seen.has(renderer.videoId)) {
    seen.add(renderer.videoId);
    out.push({
      videoId: renderer.videoId,
      title: textFromYouTubeRuns(renderer.title),
      channel: textFromYouTubeRuns(renderer.ownerText || renderer.longBylineText || renderer.shortBylineText),
      durationMs: parseLengthText(textFromYouTubeRuns(renderer.lengthText)),
    });
  }
  for (const value of Object.values(node)) collectYouTubeCandidates(value, out, seen);
  return out;
}
async function searchYouTubeNoKey(track) {
  const query = `${track.artist} ${track.title} official audio`.trim();
  const url = `${YOUTUBE_SEARCH_BASE_URL}/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%3D%3D`;
  const r = await externalFetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
      "accept-language": "en-CA,en;q=0.9",
      cookie: "CONSENT=YES+cb; SOCS=CAI",
    },
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error(`YouTube search returned ${r.status}`);
  const html = await r.text();
  const data = extractJsonAfter(html, "var ytInitialData") || extractJsonAfter(html, "ytInitialData");
  let candidates = data ? collectYouTubeCandidates(data) : [];
  if (!candidates.length) {
    const ids = [...new Set([...html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)].map((m) => m[1]))];
    candidates = ids.slice(0, 12).map((videoId) => ({ videoId, title: "", channel: "", durationMs: 0 }));
  }
  return candidates.slice(0, 12);
}
async function searchYouTubeOfficial(track) {
  const query = `${track.artist} ${track.title} official audio`.trim();
  const searchUrl = `${YOUTUBE_API_BASE_URL}/search?part=snippet&type=video&videoCategoryId=10&videoEmbeddable=true&videoSyndicated=true&maxResults=10&q=${encodeURIComponent(query)}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`;
  const searchRes = await externalFetch(searchUrl, { signal: AbortSignal.timeout(9000) });
  if (!searchRes.ok) throw new Error(`YouTube API search returned ${searchRes.status}`);
  const searchData = await searchRes.json();
  const ids = (searchData.items || []).map((item) => item.id?.videoId).filter(Boolean);
  if (!ids.length) return [];
  const videosUrl = `${YOUTUBE_API_BASE_URL}/videos?part=snippet,contentDetails,status&id=${ids.join(",")}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`;
  const videosRes = await externalFetch(videosUrl, { signal: AbortSignal.timeout(9000) });
  if (!videosRes.ok) throw new Error(`YouTube API videos returned ${videosRes.status}`);
  const videosData = await videosRes.json();
  return (videosData.items || [])
    .filter((item) => item.status?.embeddable !== false && item.status?.privacyStatus !== "private")
    .filter((item) => !(item.contentDetails?.regionRestriction?.blocked || []).includes("CA"))
    .map((item) => ({
      videoId: item.id,
      title: item.snippet?.title || "",
      channel: item.snippet?.channelTitle || "",
      durationMs: parseIsoDuration(item.contentDetails?.duration),
    }));
}
async function verifyYouTubeCandidate(candidate) {
  try {
    const url = `${YOUTUBE_OEMBED_BASE_URL}/oembed?url=${encodeURIComponent(candidate.url)}&format=json`;
    const r = await externalFetch(url, { signal: AbortSignal.timeout(6000) });
    if ([401, 403, 404].includes(r.status)) return null;
    if (!r.ok) return candidate;
    const data = await r.json();
    return {
      ...candidate,
      title: candidate.title || data.title || "",
      channel: candidate.channel || data.author_name || "",
      artwork: data.thumbnail_url || "",
    };
  } catch {
    return candidate;
  }
}
async function evaluateYouTubeCandidates(track, raw, excludeVideoIds = []) {
  const excluded = new Set(excludeVideoIds);
  const scored = raw
    .map(normalizeYouTubeCandidate)
    .filter(Boolean)
    .filter((c) => !excluded.has(c.videoId))
    .map((c) => ({ ...c, score: scoreCandidate(track, c) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  const verified = (await Promise.all(scored.map(verifyYouTubeCandidate)))
    .filter(Boolean)
    .map((c) => ({ ...c, score: scoreCandidate(track, c) }))
    .sort((a, b) => b.score - a.score);
  const best = verified[0];
  if (!best || best.score < 58 || overlapRatio(track.title, best.title) < 0.6) return null;
  const { score, artwork, ...bestClean } = best;
  const alternatives = verified.slice(1, 5).map(({ score: _score, artwork: _artwork, ...c }) => c);
  if (alternatives.length) bestClean.alternatives = alternatives;
  return { candidate: bestClean, artwork: artwork || "", score };
}
async function resolveYouTube(track, excludeVideoIds = []) {
  let officialError = null;
  if (YOUTUBE_API_KEY) {
    try {
      const official = await evaluateYouTubeCandidates(track, await searchYouTubeOfficial(track), excludeVideoIds);
      if (official) return official;
    } catch (e) {
      officialError = e;
    }
  }
  try {
    return await evaluateYouTubeCandidates(track, await searchYouTubeNoKey(track), excludeVideoIds);
  } catch (e) {
    if (officialError) throw new Error(`${officialError.message}; ${e.message}`);
    throw e;
  }
}
async function searchYouTubeTracks(query) {
  const pseudoTrack = { title: query, artist: "", durationMs: 0 };
  let raw = [];
  if (YOUTUBE_API_KEY) {
    try { raw = await searchYouTubeOfficial(pseudoTrack); } catch { raw = []; }
  }
  if (!raw.length) raw = await searchYouTubeNoKey(pseudoTrack);
  const candidates = raw
    .map(normalizeYouTubeCandidate)
    .filter(Boolean)
    .filter((c) => overlapRatio(query, `${c.title} ${c.channel}`) >= 0.45)
    .slice(0, 8);
  const verified = (await Promise.all(candidates.map(verifyYouTubeCandidate))).filter(Boolean);
  return verified.map((c) => normalizeTrack({
    trackId: `youtube:${c.videoId}`,
    title: c.title || query,
    artist: c.channel || "YouTube",
    artwork: c.artwork || `https://i.ytimg.com/vi/${c.videoId}/hqdefault.jpg`,
    durationMs: c.durationMs,
    playbackDurationMs: c.durationMs,
    trackUrl: c.url,
    source: "youtube",
    youtube: c,
    resolution: { status: "youtube", reason: "youtube_search_result", checkedAt: now() },
  })).filter(Boolean);
}
async function resolveAudius(track) {
  const query = `${track.artist} ${track.title}`.trim();
  const url = `${AUDIUS_API_BASE}/tracks/search?query=${encodeURIComponent(query)}&app_name=${encodeURIComponent(AUDIUS_APP_NAME)}&limit=10`;
  const r = await externalFetch(url, { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`Audius search returned ${r.status}`);
  const data = await r.json();
  const candidates = (data.data || [])
    .filter((item) => item.is_streamable !== false && item.duration > 60)
    .map((item) => ({
      id: String(item.id),
      title: item.title || "",
      artist: item.user?.name || "",
      channel: item.user?.name || "",
      durationMs: clampDuration(Number(item.duration) * 1000),
      artwork: item.artwork?.["1000x1000"] || item.artwork?.["480x480"] || item.artwork?.["150x150"] || "",
      url: item.permalink ? `https://audius.co${item.permalink}` : "",
    }))
    .map((c) => ({ ...c, score: scoreCandidate(track, c) }))
    .sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best || best.score < 62 || overlapRatio(track.title, best.title) < 0.6) return null;
  return best;
}
const resolveCache = new Map();
async function resolveTrack(input, opts = {}) {
  const track = normalizeTrack(input);
  if (!track) return null;
  const excludeVideoIds = Array.isArray(opts.excludeVideoIds) ? opts.excludeVideoIds : [];
  if (track.youtube && !excludeVideoIds.includes(track.youtube.videoId) && !opts.force) {
    return { ...track, resolution: { status: "youtube", reason: "existing_source", checkedAt: now() } };
  }
  const cacheKey = `${normWords(track.artist)}|${normWords(track.title)}|${Math.round((track.durationMs || 0) / 5000)}|${excludeVideoIds.sort().join(",")}`;
  const cached = resolveCache.get(cacheKey);
  const cacheTtl = ["preview", "unplayable"].includes(cached?.track?.resolution?.status) ? 5 * 60 * 1000 : 6 * 60 * 60 * 1000;
  if (cached && now() - cached.at < cacheTtl && !opts.force) {
    return { ...track, ...cached.track, title: track.title, artist: track.artist, album: track.album || cached.track.album, artwork: track.artwork || cached.track.artwork, previewUrl: track.previewUrl || cached.track.previewUrl };
  }
  let reason = "";
  try {
    const yt = await resolveYouTube(track, excludeVideoIds);
    if (yt) {
      const resolved = normalizeTrack({
        ...track,
        source: "youtube",
        youtube: yt.candidate,
        artwork: track.artwork || yt.artwork,
        playbackDurationMs: yt.candidate.durationMs || track.durationMs,
        trackUrl: yt.candidate.url,
        resolution: { status: "youtube", reason: YOUTUBE_API_KEY ? "youtube_api" : "youtube_search", checkedAt: now() },
      });
      resolveCache.set(cacheKey, { at: now(), track: resolved });
      return resolved;
    }
    reason = "no_embeddable_youtube_match";
  } catch (e) {
    reason = `youtube_unavailable:${String(e.message || e).slice(0, 80)}`;
  }
  try {
    const audius = await resolveAudius(track);
    if (audius) {
      const resolved = normalizeTrack({
        ...track,
        source: "audius",
        youtube: undefined,
        audius,
        streamUrl: `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(audius.id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`,
        artwork: track.artwork || audius.artwork,
        playbackDurationMs: audius.durationMs,
        trackUrl: audius.url || track.trackUrl,
        resolution: { status: "audius", reason: "audius_match", checkedAt: now() },
      });
      resolveCache.set(cacheKey, { at: now(), track: resolved });
      return resolved;
    }
    reason = reason || "no_audius_match";
  } catch (e) {
    reason = `${reason};audius_unavailable:${String(e.message || e).slice(0, 60)}`;
  }
  const fallback = normalizeTrack({
    ...track,
    source: "preview",
    youtube: undefined,
    streamUrl: "",
    playbackDurationMs: PREVIEW_MS,
    resolution: { status: track.previewUrl ? "preview" : "unplayable", reason, checkedAt: now() },
  });
  if (resolveCache.size > 200) resolveCache.clear();
  resolveCache.set(cacheKey, { at: now(), track: fallback });
  return fallback;
}
async function resolveYouTubeUrl(url) {
  const videoId = parseYouTubeId(url);
  if (!videoId) return null;
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let title = "YouTube song";
  let artist = "";
  let artwork = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let durationMs = 0;
  try {
    const r = await externalFetch(`${YOUTUBE_OEMBED_BASE_URL}/oembed?url=${encodeURIComponent(watchUrl)}&format=json`, { signal: AbortSignal.timeout(7000) });
    if (r.ok) {
      const data = await r.json();
      title = data.title || title;
      artist = data.author_name || "";
      artwork = data.thumbnail_url || artwork;
    }
  } catch { /* keep the ID; the player will surface any embed error */ }
  if (YOUTUBE_API_KEY) {
    try {
      const r = await externalFetch(`${YOUTUBE_API_BASE_URL}/videos?part=contentDetails,snippet&id=${videoId}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`, { signal: AbortSignal.timeout(7000) });
      if (r.ok) {
        const item = (await r.json()).items?.[0];
        durationMs = parseIsoDuration(item?.contentDetails?.duration);
        title = item?.snippet?.title || title;
        artist = item?.snippet?.channelTitle || artist;
      }
    } catch { /* duration is optional */ }
  }
  if (!durationMs) {
    try {
      const r = await externalFetch(`${YOUTUBE_SEARCH_BASE_URL}/watch?v=${videoId}`, {
        headers: { "user-agent": "Mozilla/5.0", "accept-language": "en-CA,en;q=0.9", cookie: "CONSENT=YES+cb; SOCS=CAI" },
        signal: AbortSignal.timeout(7000),
      });
      if (r.ok) {
        const html = await r.text();
        const m = html.match(/"lengthSeconds":"(\d+)"/);
        if (m) durationMs = parseInt(m[1], 10) * 1000;
      }
    } catch { /* duration is optional */ }
  }
  const split = title.split(/\s+-\s+/);
  if (split.length >= 2 && !artist.toLowerCase().includes(split[0].toLowerCase())) {
    artist = split[0];
    title = split.slice(1).join(" - ");
  }
  return normalizeTrack({
    trackId: `youtube:${videoId}`,
    title,
    artist,
    artwork,
    durationMs,
    playbackDurationMs: durationMs,
    trackUrl: watchUrl,
    source: "youtube",
    youtube: { videoId, title, channel: artist, durationMs, url: watchUrl },
    resolution: { status: "youtube", reason: "direct_youtube_url", checkedAt: now() },
  });
}
const rateBuckets = new Map();
function rateLimit(req, res, key, limit, windowMs) {
  const id = `${key}:${req.ip || req.socket?.remoteAddress || "unknown"}`;
  const current = rateBuckets.get(id);
  if (!current || now() - current.start >= windowMs) {
    rateBuckets.set(id, { start: now(), count: 1 });
    return true;
  }
  current.count++;
  if (current.count <= limit) return true;
  res.status(429).json({ ok: false, reason: "rate_limited" });
  return false;
}

// ---- room state ----------------------------------------------------------
function getRoom(code) {
  const row = db.prepare("SELECT * FROM rooms WHERE code = ?").get(code.toUpperCase());
  if (!row) return null;
  row.now_playing = row.now_playing ? JSON.parse(row.now_playing) : null;
  return row;
}
function activeMemberIds(code) {
  const set = typeof socketsByRoom !== "undefined" ? socketsByRoom.get(code) : null;
  const ids = new Set();
  if (set) for (const ws of set) if (ws.meshMemberId) ids.add(ws.meshMemberId);
  return ids;
}
function membersOf(roomId, code = "") {
  const active = activeMemberIds(code);
  return db.prepare("SELECT id, nickname, is_host, joined_at, last_seen FROM members WHERE room_id = ? ORDER BY joined_at ASC").all(roomId)
    .map((m) => ({
      id: m.id,
      nickname: m.nickname,
      isHost: !!m.is_host,
      joinedAt: m.joined_at,
      lastSeen: m.last_seen,
      active: active.has(m.id) || m.last_seen > now() - 45000,
    }));
}
function queueOf(roomId) {
  return db.prepare("SELECT id, track, added_by, added_at FROM queue WHERE room_id = ? ORDER BY position ASC").all(roomId)
    .map((q) => ({ id: q.id, track: JSON.parse(q.track), addedBy: q.added_by, addedAt: q.added_at }));
}
function roomState(code, req = null) {
  const room = getRoom(code);
  if (!room) return null;
  return {
    id: room.id,
    code: room.code,
    name: room.name,
    status: room.status,
    hostId: room.host_id,
    members: membersOf(room.id, room.code),
    queue: queueOf(room.id),
    nowPlaying: room.now_playing,
    createdAt: room.created_at,
    endedAt: room.ended_at,
    shareUrl: roomShareUrl(room.code, req),
    joinPath: roomJoinPath(room.code),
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
function startTrack(room, trackInput, opts = {}) {
  const track = normalizeTrack(trackInput) || trackInput;
  const durationMs = trackDurationMs(track);
  const requestedOffset = Number(opts.startOffsetSec ?? opts.heardAt ?? 0);
  // A heard-at offset only makes sense for a full-song source. A 30-second
  // preview clip is an unknown excerpt, so it always starts at zero.
  const offsetSec = track.source === "preview" || !Number.isFinite(requestedOffset)
    ? 0
    : Math.max(0, Math.min(requestedOffset, Math.max(0, durationMs / 1000 - 1)));
  const np = {
    track,
    startedAt: now() - offsetSec * 1000,
    paused: false,
    pausedPos: offsetSec,
    durationMs,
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
    startTrack(room, normalizeTrack(next) || next);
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
app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));
app.get("/", (req, res) => serveIndex(req, res));
app.get("/r/:code", (req, res) => serveIndex(req, res, String(req.params.code || "").toUpperCase()));
app.get("/join/:code", (req, res) => serveIndex(req, res, String(req.params.code || "").toUpperCase()));
app.use(express.static(path.join(__dirname, "public"), { index: false }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.get("/api/health", (req, res) => res.json({
  ok: true,
  time: now(),
  audd: !!AUDD_TOKEN,
  youtubeApi: !!YOUTUBE_API_KEY,
  publicBaseUrlConfigured: !!PUBLIC_BASE_URL,
  sources: ["youtube", "audius", "preview"],
}));
app.get("/api/time", (req, res) => res.json({ serverTime: now() }));

function publicRoomSummary(row, req = null) {
  const members = membersOf(row.id, row.code);
  const host = members.find((m) => m.isHost) || members[0] || null;
  const np = row.now_playing ? (typeof row.now_playing === "string" ? JSON.parse(row.now_playing) : row.now_playing) : null;
  const queueCount = db.prepare("SELECT COUNT(*) AS n FROM queue WHERE room_id = ?").get(row.id).n;
  return {
    code: row.code,
    name: row.name,
    status: row.status,
    hostNickname: host?.nickname || row.name,
    memberCount: members.length,
    activeMemberCount: members.filter((m) => m.active).length,
    queueCount,
    hasNowPlaying: !!np,
    nowPlaying: np ? {
      title: np.track?.title || "",
      artist: np.track?.artist || "",
      artwork: np.track?.artwork || "",
      source: np.track?.source || (np.track?.youtube?.videoId ? "youtube" : np.track?.streamUrl ? "audius" : "preview"),
      paused: !!np.paused,
      startedAt: np.startedAt,
      durationMs: np.durationMs || trackDurationMs(np.track),
    } : null,
    shareUrl: roomShareUrl(row.code, req),
    joinPath: roomJoinPath(row.code),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  };
}
app.get("/api/rooms", (req, res) => {
  const rows = db.prepare("SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 100").all();
  const rooms = rows.map((row) => publicRoomSummary(row, req));
  const rank = (r) => r.status !== "live" ? 2 : r.hasNowPlaying ? 0 : 1;
  rooms.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
  res.json({ rooms: rooms.slice(0, 50), serverTime: now() });
});

// Match a recognized track to a live room that is playing it (join by listening).
app.post("/api/rooms/match", (req, res) => {
  const { title, artist, trackId, youtubeVideoId } = req.body || {};
  if (!title && !trackId) return res.status(400).json({ ok: false, reason: "missing_track" });
  const rows = db.prepare("SELECT * FROM rooms WHERE status = 'live' AND now_playing IS NOT NULL ORDER BY updated_at DESC").all();
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const row of rows) {
    const np = JSON.parse(row.now_playing);
    const t = np.track;
    if (trackId && t.trackId && String(t.trackId) === String(trackId)) return res.json({ ok: true, code: row.code });
    if (youtubeVideoId && t.youtube?.videoId === youtubeVideoId) return res.json({ ok: true, code: row.code });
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
  res.status(201).json({ room: roomState(code, req), member: { id: memberId, nickname, isHost: true, token: memberToken } });
});

app.get("/api/rooms/:code", (req, res) => {
  const state = roomState(req.params.code, req);
  if (!state) return res.status(404).json({ ok: false, reason: "room_not_found" });
  res.json({ room: state });
});

app.post("/api/rooms/:code/join", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  if (room.status === "ended") return res.status(410).json({ ok: false, reason: "room_ended" });
  const suppliedToken = cleanText(req.body?.memberToken, 80);
  if (suppliedToken) {
    const existing = db.prepare("SELECT * FROM members WHERE room_id = ? AND token = ?").get(room.id, suppliedToken);
    if (existing) {
      db.prepare("UPDATE members SET last_seen = ? WHERE id = ?").run(now(), existing.id);
      touchRoom(room);
      broadcastState(room.code);
      return res.json({
        room: roomState(room.code, req),
        member: { id: existing.id, nickname: existing.nickname, isHost: !!existing.is_host, token: existing.token },
        resumed: true,
      });
    }
  }
  const nickname = cleanNickname(req.body?.nickname) || genNickname();
  const memberId = uid();
  const memberToken = token();
  db.prepare("INSERT INTO members (id, room_id, nickname, is_host, token, joined_at, last_seen) VALUES (?, ?, ?, 0, ?, ?, ?)")
    .run(memberId, room.id, nickname, memberToken, now(), now());
  touchRoom(room);
  broadcastState(room.code);
  res.status(201).json({ room: roomState(room.code, req), member: { id: memberId, nickname, isHost: false, token: memberToken } });
});

app.post("/api/rooms/:code/heartbeat", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  db.prepare("UPDATE members SET last_seen = ? WHERE id = ?").run(now(), member.id);
  res.json({ ok: true, serverTime: now() });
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

app.post("/api/rooms/:code/queue", async (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  if (room.status === "ended") return res.status(410).json({ ok: false, reason: "room_ended" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  const track = await resolveTrack(req.body?.track);
  if (!isPlayableTrack(track)) return res.status(400).json({ ok: false, reason: "invalid_track" });
  const pos = (db.prepare("SELECT MAX(position) AS m FROM queue WHERE room_id = ?").get(room.id).m ?? -1) + 1;
  const itemId = uid();
  db.prepare("INSERT INTO queue (id, room_id, position, track, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(itemId, room.id, pos, JSON.stringify(track), member.id, now());
  touchRoom(room);
  broadcastState(room.code);
  res.status(201).json({ ok: true, itemId, track });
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

app.post("/api/rooms/:code/play", requireHost, async (req, res) => {
  const track = await resolveTrack(req.body?.track);
  if (!isPlayableTrack(track)) return res.status(400).json({ ok: false, reason: "invalid_track" });
  const q = queueOf(req.room.id);
  const existing = q.find((item) => item.track.trackId === track.trackId);
  if (existing) {
    db.prepare("UPDATE queue SET track = ? WHERE id = ?").run(JSON.stringify(track), existing.id);
  } else {
    const maxPos = db.prepare("SELECT MAX(position) AS m FROM queue WHERE room_id = ?").get(req.room.id).m ?? -1;
    db.prepare("INSERT INTO queue (id, room_id, position, track, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(uid(), req.room.id, maxPos + 1, JSON.stringify(track), req.member.id, now());
  }
  startTrack(req.room, track, { heardAt: req.body?.heardAt ?? null });
  broadcastState(req.room.code);
  res.json({ ok: true, track, room: roomState(req.room.code, req) });
});

app.post("/api/rooms/:code/pause", requireHost, (req, res) => {
  const np = req.room.now_playing;
  if (np && !np.paused) {
    np.pausedPos = Math.min(Math.max((now() - np.startedAt) / 1000, 0), (np.durationMs || trackDurationMs(np.track)) / 1000);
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

app.post("/api/rooms/:code/ended", requireHost, (req, res) => {
  const np = req.room.now_playing;
  if (!np) return res.json({ ok: true, stale: true });
  if (req.body?.trackId && String(req.body.trackId) !== String(np.track?.trackId)) {
    return res.json({ ok: true, stale: true });
  }
  if (req.body?.startedAt && Number(req.body.startedAt) !== Number(np.startedAt)) {
    return res.json({ ok: true, stale: true });
  }
  advanceRoom(req.room);
  broadcastState(req.room.code);
  res.json({ ok: true, room: roomState(req.room.code, req) });
});

app.post("/api/rooms/:code/source-failed", async (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false, reason: "room_not_found" });
  const member = memberFromRequest(req, room);
  if (!member) return res.status(401).json({ ok: false, reason: "not_a_member" });
  const np = room.now_playing;
  if (!np?.track) return res.json({ ok: true, stale: true });
  if (req.body?.trackId && String(req.body.trackId) !== String(np.track.trackId)) {
    return res.json({ ok: true, stale: true });
  }
  const failedVideoId = parseYouTubeId(req.body?.videoId || np.track.youtube?.videoId || "");
  if (!failedVideoId || np.track.youtube?.videoId !== failedVideoId) {
    return res.json({ ok: true, stale: true });
  }
  if (np.lastSourceFailureAt && now() - np.lastSourceFailureAt < 5000) {
    return res.json({ ok: true, room: roomState(room.code, req), throttled: true });
  }
  const failed = [...new Set([...(np.failedVideoIds || []), failedVideoId])];
  const resolved = await resolveTrack(np.track, { excludeVideoIds: failed, force: true });
  if (!isPlayableTrack(resolved)) {
    advanceRoom(room);
    broadcastState(room.code);
    return res.json({ ok: true, track: null, room: roomState(room.code, req), advanced: true });
  }
  np.track = resolved;
  np.durationMs = trackDurationMs(resolved);
  np.failedVideoIds = failed;
  np.lastSourceFailureAt = now();
  saveNowPlaying(room, np);
  broadcastState(room.code);
  res.json({ ok: true, track: resolved, room: roomState(room.code, req) });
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

// ---- full-song source resolution ------------------------------------------
app.post("/api/resolve-track", async (req, res) => {
  if (!rateLimit(req, res, "resolve-track", 60, 60 * 1000)) return;
  const track = await resolveTrack(req.body?.track, {
    excludeVideoIds: Array.isArray(req.body?.excludeVideoIds) ? req.body.excludeVideoIds : [],
  });
  if (!track) return res.status(400).json({ ok: false, reason: "invalid_track" });
  res.json({ ok: true, track, playable: isPlayableTrack(track) });
});
app.post("/api/resolve-url", async (req, res) => {
  if (!rateLimit(req, res, "resolve-url", 60, 60 * 1000)) return;
  const track = await resolveYouTubeUrl(req.body?.url || "");
  if (!track) return res.status(400).json({ ok: false, reason: "unsupported_url" });
  res.json({ ok: true, track });
});

// ---- catalogue search (iTunes metadata + previews, no auth) ----------------
app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  if (/youtube\.com|youtu\.be/i.test(q) && parseYouTubeId(q)) {
    const track = await resolveYouTubeUrl(q);
    return res.json({ tracks: track ? [track] : [] });
  }
  try {
    const url = `${ITUNES_SEARCH_BASE_URL}/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=25`;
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
      playbackDurationMs: PREVIEW_MS,
      trackUrl: t.trackViewUrl || "",
      source: "preview",
      isPreview: true,
    }));
    if (!tracks.length) {
      try {
        const youtubeTracks = await searchYouTubeTracks(q);
        if (youtubeTracks.length) return res.json({ tracks: youtubeTracks });
      } catch { /* return the empty catalogue result below */ }
    }
    res.json({ tracks });
  } catch (e) {
    try {
      const youtubeTracks = await searchYouTubeTracks(q);
      if (youtubeTracks.length) return res.json({ tracks: youtubeTracks });
    } catch { /* fall through to catalogue error */ }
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
      durationMs: result.apple_music?.attributes?.durationInMillis || result.spotify?.duration_ms || 0,
    };
    res.json({ ok: true, match });
  } catch (e) {
    res.json({ ok: false, reason: "recognition_error", detail: String(e.message || e).slice(0, 200) });
  }
});

// ---- playback tick: advance when the full song (or preview fallback) ends --
setInterval(() => {
  try {
    const rooms = db.prepare("SELECT * FROM rooms WHERE status = 'live' AND now_playing IS NOT NULL").all();
    for (const row of rooms) {
      const np = JSON.parse(row.now_playing);
      if (np.paused) continue;
      if (now() - np.startedAt >= (np.durationMs || trackDurationMs(np.track))) {
        row.now_playing = np;
        advanceRoom(row);
        broadcastState(row.code);
      }
    }
    // End rooms abandoned for over 30 minutes. Member rows remain after a
    // tab closes, so presence is based on sockets/heartbeats and last activity.
    const stale = db.prepare("SELECT * FROM rooms WHERE status = 'live'").all();
    for (const row of stale) {
      const members = membersOf(row.id, row.code);
      const activeCount = members.filter((m) => m.active).length;
      const lastActivity = Math.max(row.updated_at, ...members.map((m) => m.lastSeen || 0));
      if (activeCount === 0 && now() - lastActivity > 30 * 60 * 1000) {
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
  ws.meshRoomCode = code;
  ws.meshMemberId = memberId;
  socketsByRoom.get(code).add(ws);
  db.prepare("UPDATE members SET last_seen = ? WHERE id = ?").run(now(), memberId);
  const state = roomState(code);
  if (state) ws.send(JSON.stringify({ type: "state", room: state }));
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type === "ping") {
        if (memberId) db.prepare("UPDATE members SET last_seen = ? WHERE id = ?").run(now(), memberId);
        ws.send(JSON.stringify({ type: "pong", serverTime: now() }));
      }
    } catch { /* ignore */ }
  });
  ws.on("close", () => {
    const set = socketsByRoom.get(code);
    if (set) { set.delete(ws); if (set.size === 0) socketsByRoom.delete(code); }
    broadcastState(code);
  });
});

// Recover from a restart: keep live rooms and their queues, clear playback
// positions (the host can press play again).
db.prepare("UPDATE rooms SET now_playing = NULL WHERE status = 'live'").run();
const old = db.prepare("UPDATE rooms SET status = 'ended', ended_at = ? WHERE status = 'live' AND updated_at < ?").run(now(), now() - 10 * 60 * 1000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MESH listening on port ${PORT} (AudD ${AUDD_TOKEN ? "configured" : "NOT configured — set AUDD_API_TOKEN"})`);
});
