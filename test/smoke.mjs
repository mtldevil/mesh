import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-test-"));

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const stub = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/youtube/results") {
    const q = url.searchParams.get("search_query") || "";
    let renderers = [];
    if (q.includes("Get Lucky")) {
      renderers = [
        { videoRenderer: { videoId: "5NV6Rdv1a3I", title: { runs: [{ text: "Daft Punk - Get Lucky (Official Audio)" }] }, ownerText: { runs: [{ text: "Daft Punk" }] }, lengthText: { simpleText: "4:08" } } },
        { videoRenderer: { videoId: "ABCDEFGHIJK", title: { runs: [{ text: "Daft Punk - Get Lucky (Official Video)" }] }, ownerText: { runs: [{ text: "Daft Punk" }] }, lengthText: { simpleText: "4:09" } } },
        { videoRenderer: { videoId: "12345678901", title: { runs: [{ text: "Daft Punk - Get Lucky (Official Audio)" }] }, ownerText: { runs: [{ text: "Daft Punk" }] }, lengthText: { simpleText: "4:08" } } },
        { videoRenderer: { videoId: "COVERCOVER1", title: { runs: [{ text: "Get Lucky cover" }] }, ownerText: { runs: [{ text: "Someone Else" }] }, lengthText: { simpleText: "3:01" } } },
      ];
    } else if (q.includes("YouTube Only Song")) {
      renderers = [
        { videoRenderer: { videoId: "YTONLY12345", title: { runs: [{ text: "Some Artist - YouTube Only Song (Official Audio)" }] }, ownerText: { runs: [{ text: "Some Artist" }] }, lengthText: { simpleText: "3:33" } } },
      ];
    } else {
      renderers = [
        { videoRenderer: { videoId: "ZZZZZZZZZZZ", title: { runs: [{ text: "Unrelated tutorial" }] }, ownerText: { runs: [{ text: "Random Channel" }] }, lengthText: { simpleText: "12:00" } } },
      ];
    }
    const data = { contents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: renderers } }] } } };
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`);
    return;
  }
  if (url.pathname === "/youtube/oembed") {
    const watch = new URL(url.searchParams.get("url"));
    const id = watch.searchParams.get("v");
    if (id === "12345678901") return sendJson(res, 401, { error: "embedding disabled" });
    return sendJson(res, 200, {
      title: id === "DIRECT12345" ? "Direct Artist - Direct Song (Official Audio)" : "Daft Punk - Get Lucky (Official Audio)",
      author_name: id === "DIRECT12345" ? "Direct Artist" : "Daft Punk",
      thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    });
  }
  if (url.pathname === "/youtube/watch") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<html><script>{"lengthSeconds":"213"}</script></html>');
    return;
  }
  if (url.pathname === "/audius/v1/tracks/search") {
    const q = url.searchParams.get("query") || "";
    if (q.includes("Audius Song")) {
      return sendJson(res, 200, { data: [{
        id: "audius123",
        title: "Audius Song",
        duration: 201,
        is_streamable: true,
        user: { name: "Independent Artist" },
        artwork: { "480x480": "https://example.test/audius.jpg" },
        permalink: "/independent/audius-song",
      }] });
    }
    return sendJson(res, 200, { data: [{
      id: "weak123",
      title: "Something Else Entirely",
      duration: 190,
      is_streamable: true,
      user: { name: "Nobody" },
    }] });
  }
  if (url.pathname === "/itunes/search") {
    if ((url.searchParams.get("term") || "").includes("YouTube Only Song")) {
      return sendJson(res, 200, { results: [] });
    }
    return sendJson(res, 200, { results: [{
      trackId: 123,
      trackName: "Get Lucky",
      artistName: "Daft Punk",
      collectionName: "Random Access Memories",
      artworkUrl100: "https://example.test/100x100bb.jpg",
      previewUrl: "https://example.test/preview.m4a",
      trackTimeMillis: 248000,
      trackViewUrl: "https://music.apple.com/example",
    }] });
  }
  sendJson(res, 404, { error: "not found" });
});

await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = stub.address().port;
const meshPort = 31000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${meshPort}`;
const child = spawn(process.execPath, ["server.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(meshPort),
    MESH_DATA_DIR: dataDir,
    PUBLIC_BASE_URL: "https://mesh.example.test",
    AUDD_API_TOKEN: "",
    YOUTUBE_API_KEY: "",
    YOUTUBE_SEARCH_BASE_URL: `http://127.0.0.1:${stubPort}/youtube`,
    YOUTUBE_OEMBED_BASE_URL: `http://127.0.0.1:${stubPort}/youtube`,
    AUDIUS_API_BASE: `http://127.0.0.1:${stubPort}/audius/v1`,
    ITUNES_SEARCH_BASE_URL: `http://127.0.0.1:${stubPort}/itunes`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let childOutput = "";
child.stdout.on("data", (d) => { childOutput += d; });
child.stderr.on("data", (d) => { childOutput += d; });

async function api(pathname, { method = "GET", body, token } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-member-token": token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: res.status, json, text };
}
async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const { status, json } = await api("/api/health");
      if (status === 200 && json.ok) return json;
    } catch { /* server still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`MESH did not start. Output:\n${childOutput}`);
}

try {
  const health = await waitForHealth();
  assert.deepEqual(health.sources, ["youtube", "audius", "preview"]);
  assert.equal(health.publicBaseUrlConfigured, true);

  const getLucky = {
    trackId: "itunes-get-lucky",
    title: "Get Lucky",
    artist: "Daft Punk",
    album: "Random Access Memories",
    artwork: "https://example.test/art.jpg",
    previewUrl: "https://example.test/preview.m4a",
    durationMs: 248000,
    source: "preview",
    isPreview: true,
  };
  const resolvedYt = await api("/api/resolve-track", { method: "POST", body: { track: getLucky } });
  assert.equal(resolvedYt.json.track.source, "youtube");
  assert.equal(resolvedYt.json.track.youtube.videoId, "5NV6Rdv1a3I");
  assert.equal(resolvedYt.json.track.playbackDurationMs, 248000);
  assert.ok(resolvedYt.json.track.youtube.alternatives.some((c) => c.videoId === "ABCDEFGHIJK"));
  assert.ok(!resolvedYt.json.track.youtube.alternatives.some((c) => c.videoId === "12345678901"));

  const audiusTrack = {
    trackId: "audius-song",
    title: "Audius Song",
    artist: "Independent Artist",
    previewUrl: "https://example.test/preview.m4a",
    durationMs: 200000,
    source: "preview",
  };
  const resolvedAudius = await api("/api/resolve-track", { method: "POST", body: { track: audiusTrack } });
  assert.equal(resolvedAudius.json.track.source, "audius");
  assert.match(resolvedAudius.json.track.streamUrl, /\/audius\/v1\/tracks\/audius123\/stream/);
  assert.equal(resolvedAudius.json.track.playbackDurationMs, 201000);

  const previewTrack = {
    trackId: "preview-song",
    title: "Preview Song",
    artist: "Preview Artist",
    previewUrl: "https://example.test/preview.m4a",
    durationMs: 180000,
    source: "preview",
  };
  const resolvedPreview = await api("/api/resolve-track", { method: "POST", body: { track: previewTrack } });
  assert.equal(resolvedPreview.json.track.source, "preview");
  assert.equal(resolvedPreview.json.track.playbackDurationMs, 30000);

  const direct = await api("/api/resolve-url", {
    method: "POST",
    body: { url: "https://www.youtube.com/watch?v=DIRECT12345" },
  });
  assert.equal(direct.json.track.source, "youtube");
  assert.equal(direct.json.track.durationMs, 213000);
  assert.equal(direct.json.track.artist, "Direct Artist");

  const youtubeOnlySearch = await api(`/api/search?q=${encodeURIComponent("YouTube Only Song")}`);
  assert.equal(youtubeOnlySearch.json.tracks[0].source, "youtube");
  assert.equal(youtubeOnlySearch.json.tracks[0].youtube.videoId, "YTONLY12345");

  const created = await api("/api/rooms", { method: "POST", body: { nickname: "🌴happy_bunny" } });
  assert.equal(created.status, 201);
  const code = created.json.room.code;
  const host = created.json.member;
  assert.equal(created.json.room.shareUrl, `https://mesh.example.test/r/${code}`);
  assert.equal(created.json.room.joinPath, `/r/${code}`);

  const beforePlay = Date.now();
  const played = await api(`/api/rooms/${code}/play`, {
    method: "POST",
    token: host.token,
    body: { track: getLucky, heardAt: 57 },
  });
  assert.equal(played.json.track.source, "youtube");
  assert.equal(played.json.room.nowPlaying.durationMs, 248000);
  assert.equal(played.json.room.nowPlaying.pausedPos, 57);
  assert.ok(Math.abs((beforePlay - played.json.room.nowPlaying.startedAt) - 57000) < 3000);

  const landing = await fetch(`${base}/r/${code}`);
  const landingHtml = await landing.text();
  assert.equal(landing.status, 200);
  assert.match(landingHtml, new RegExp(`https://mesh\\.example\\.test/r/${code}`));
  assert.match(landingHtml, /property="og:title" content="Join /);
  assert.match(landingHtml, /id="yt-dock"/);
  assert.match(landingHtml, /id="sound-gate"/);
  assert.match(landingHtml, /Scan to join instantly/);

  const rooms = await api("/api/rooms");
  const summary = rooms.json.rooms.find((r) => r.code === code);
  assert.equal(summary.nowPlaying.title, "Get Lucky");
  assert.equal(summary.nowPlaying.source, "youtube");
  assert.equal(summary.shareUrl, `https://mesh.example.test/r/${code}`);
  assert.ok(summary.activeMemberCount >= 1);
  assert.ok(summary.hostNickname);

  const joined = await api(`/api/rooms/${code}/join`, { method: "POST", body: { nickname: "🍍tropical_wizard" } });
  assert.equal(joined.status, 201);
  const guest = joined.json.member;
  const resumed = await api(`/api/rooms/${code}/join`, {
    method: "POST",
    body: { nickname: "🦊sneaky_fox", memberToken: guest.token },
  });
  assert.equal(resumed.json.resumed, true);
  assert.equal(resumed.json.member.id, guest.id);
  assert.equal(resumed.json.room.members.length, 2);

  const heartbeat = await api(`/api/rooms/${code}/heartbeat`, { method: "POST", token: guest.token, body: {} });
  assert.equal(heartbeat.json.ok, true);

  const queued = await api(`/api/rooms/${code}/queue`, {
    method: "POST",
    token: guest.token,
    body: { track: audiusTrack },
  });
  assert.equal(queued.json.track.source, "audius");

  const paused = await api(`/api/rooms/${code}/pause`, { method: "POST", token: host.token, body: {} });
  assert.equal(paused.json.ok, true);
  const pausedState = await api(`/api/rooms/${code}`);
  assert.ok(pausedState.json.room.nowPlaying.pausedPos >= 57);
  assert.ok(pausedState.json.room.nowPlaying.pausedPos < 65);
  await api(`/api/rooms/${code}/resume`, { method: "POST", token: host.token, body: {} });
  const resumedState = await api(`/api/rooms/${code}`);
  const startedAtBeforeFailure = resumedState.json.room.nowPlaying.startedAt;

  const sourceFailed = await api(`/api/rooms/${code}/source-failed`, {
    method: "POST",
    token: guest.token,
    body: { trackId: getLucky.trackId, videoId: "5NV6Rdv1a3I", reason: 101 },
  });
  assert.equal(sourceFailed.json.track.source, "youtube");
  assert.equal(sourceFailed.json.track.youtube.videoId, "ABCDEFGHIJK");
  assert.equal(sourceFailed.json.room.nowPlaying.startedAt, startedAtBeforeFailure);

  const staleEnded = await api(`/api/rooms/${code}/ended`, {
    method: "POST",
    token: host.token,
    body: { trackId: "not-current", startedAt: startedAtBeforeFailure },
  });
  assert.equal(staleEnded.json.stale, true);
  const ended = await api(`/api/rooms/${code}/ended`, {
    method: "POST",
    token: host.token,
    body: { trackId: getLucky.trackId, startedAt: startedAtBeforeFailure },
  });
  assert.equal(ended.json.room.nowPlaying.track.source, "audius");
  assert.equal(ended.json.room.nowPlaying.durationMs, 201000);

  const appJs = await (await fetch(`${base}/app.js`)).text();
  assert.match(appJs, /youtube\.com\/iframe_api/);
  assert.match(appJs, /source-failed/);
  assert.match(appJs, /\/r\/\$\{code\}/);
  assert.match(appJs, /navigator\.share/);

  console.log("MESH smoke tests passed: full-song resolution, QR landing, sharing summary, resume, source fallback, queue advance.");
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
}
