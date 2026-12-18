// MESH frontend: lobby, rooms, listen-and-ID, synced playback, TV mode.
const $ = (id) => document.getElementById(id);
const FALLBACK_PREVIEW_MS = 30000;
const audio = $("audio");

// ---------- identity ----------
const EMOJIS = ["🌴","🎃","🍍","🦄","🐼","🦊","🐸","🍕","🌈","⚡","🍩","🦉","🐙","🌙","🔥","🍓","🐢","🎸","🚀","🧁","🦖","🍉","🐝","🎈"];
const ADVERBS = ["happy","spooky","tropical","sleepy","groovy","cosmic","salty","fuzzy","lucky","wobbly","silent","electric","mellow","zesty","dreamy","funky","bouncy","velvet","snappy","cloudy","sneaky","jolly","peppy","dizzy"];
const CUTE = ["bunny","ninja","wizard","panda","otter","taco","pickle","muffin","rocket","llama","donut","penguin","tiger","cookie","waffle","bubble","mango","pixel","noodle","marshmallow","kitten","badger","sushi","comet"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
function genNickname() { return `${pick(EMOJIS)}${pick(ADVERBS)}_${pick(CUTE)}`; }

let myNickname = localStorage.getItem("mesh_nickname") || genNickname();
localStorage.setItem("mesh_nickname", myNickname);
let myMember = null; // {id, nickname, isHost, token}
let room = null;     // latest room state from server
let serverOffsetMs = 0;
let ws = null, pollTimer = null, driftTimer = null, lobbyTimer = null;
let heartbeatTimer = null, wsPingTimer = null, offsetTimer = null;
let currentPlaybackKey = null;
let localFallbackPlaybackKey = null;
let listenSession = null;
let lobbyRooms = [];
let soundUnlocked = false;
let ytPlayer = null, ytApiPromise = null, ytPlayerPromise = null;
let ytLoadedVideoId = null, ytPlayerState = -1, ytLastSeekAt = 0;
let ytErrorHandlingFor = null;

function toast(msg, ms = 3500) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.hidden = true; }, ms);
}
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }

// Placeholder art for tracks with no artwork (and before anything plays).
const PLACEHOLDER_ART = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600">` +
  `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
  `<stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#ff5c8a"/></linearGradient></defs>` +
  `<rect width="600" height="600" fill="url(#g)"/>` +
  `<circle cx="300" cy="300" r="180" fill="#ffffff" fill-opacity="0.12"/>` +
  `<text x="300" y="390" font-size="250" text-anchor="middle" fill="#ffffff" fill-opacity="0.9" font-family="sans-serif">♪</text></svg>`
);
window.MESH_PLACEHOLDER = PLACEHOLDER_ART;
function setArtwork(img, url) {
  if (!img) return;
  img.onerror = () => { if (img.src !== PLACEHOLDER_ART) img.src = PLACEHOLDER_ART; };
  img.src = url || PLACEHOLDER_ART;
}


// ---------- playback sources + sharing helpers ----------
function sourceLabel(track) {
  if (!track) return "";
  if (track.source === "youtube" || track.youtube?.videoId) return "Full song · YouTube";
  if (track.source === "audius" || track.streamUrl) return "Full song · Audius";
  return "30-second preview fallback";
}
function trackDurationSec(track) {
  if (!track) return FALLBACK_PREVIEW_MS / 1000;
  if (track.playbackDurationMs > 0) return track.playbackDurationMs / 1000;
  if (track.source !== "preview" && track.durationMs > 0) return track.durationMs / 1000;
  return track.source === "youtube" ? 15 * 60 : FALLBACK_PREVIEW_MS / 1000;
}
function nowPlayingDurationSec(np) {
  if (!np) return 0;
  return np.durationMs > 0 ? np.durationMs / 1000 : trackDurationSec(np.track);
}
function extractRoomCode(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  const pathMatch = raw.match(/\/(?:r|join)\/([A-Za-z0-9]{6})(?:[/?#]|$)/);
  if (pathMatch) return pathMatch[1].toUpperCase();
  try {
    const url = new URL(raw, location.origin);
    const queryCode = url.searchParams.get("room");
    if (queryCode) return queryCode.toUpperCase();
  } catch { /* plain code below */ }
  const plain = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return plain.length === 6 ? plain : "";
}
function memberTokenKey(code) { return `mesh_member_${code}`; }
function storedMemberToken(code) {
  try { return localStorage.getItem(memberTokenKey(code)) || ""; } catch { return ""; }
}
function storeMemberToken(code, member) {
  if (!code || !member?.token) return;
  try { localStorage.setItem(memberTokenKey(code), member.token); } catch { /* private mode */ }
}
function clearMemberToken(code) {
  if (!code) return;
  try { localStorage.removeItem(memberTokenKey(code)); } catch { /* ignore */ }
}
async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    toast(ok ? successMessage : text);
    return ok;
  }
}
async function shareInvite({ code, name, shareUrl, nowPlaying } = {}) {
  if (!code) return;
  const url = roomLink(code, shareUrl);
  const song = nowPlaying?.title ? ` Now playing ${nowPlaying.title}${nowPlaying.artist ? ` by ${nowPlaying.artist}` : ""}.` : "";
  const data = {
    title: `Join ${name || "my MESH room"}`,
    text: `Join my MESH room ${code} and play in sync.${song}`,
    url,
  };
  if (navigator.share) {
    try {
      await navigator.share(data);
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  await copyText(url, "Invite link copied.");
}
async function resolveTrackForPlay(track, { announce = true } = {}) {
  if (!track) return null;
  if (track.source === "youtube" || track.source === "audius" || track.youtube?.videoId || track.streamUrl) return track;
  if (announce) toast("Finding the full song…", 9000);
  try {
    const res = await api("/api/resolve-track", { method: "POST", body: JSON.stringify({ track }) });
    const resolved = res.track || track;
    if (announce) {
      toast(resolved.source === "youtube"
        ? "Full song found on YouTube."
        : resolved.source === "audius"
          ? "Full song found on Audius."
          : "No full-song source matched — using the preview fallback.");
    }
    return resolved;
  } catch {
    if (announce) toast("Full-song lookup failed — using the preview fallback.");
    return track;
  }
}
function showSoundGate() {
  if (!room?.nowPlaying || room.nowPlaying.paused || soundUnlocked) return;
  $("sound-gate").hidden = false;
}
function hideSoundGate() { $("sound-gate").hidden = true; }
function unlockSound() {
  soundUnlocked = true;
  hideSoundGate();
  try {
    ytPlayer?.unMute?.();
    ytPlayer?.setVolume?.(100);
    if (room?.nowPlaying && !room.nowPlaying.paused) ytPlayer?.playVideo?.();
  } catch { /* player may still be loading */ }
  if (room?.nowPlaying && !room.nowPlaying.paused && room.nowPlaying.track?.source !== "youtube") {
    audio.play().catch(() => {});
  }
  if (room) syncPlayback();
}

// ---------- api ----------
async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (myMember?.token) headers["X-Member-Token"] = myMember.token;
  const res = await fetch(path, { ...opts, headers });
  return res.json();
}
async function estimateOffset() {
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    try {
      const { serverTime } = await api("/api/time");
      const t1 = Date.now();
      samples.push(serverTime - (t0 + t1) / 2);
    } catch { /* ignore */ }
  }
  if (samples.length) {
    samples.sort((a, b) => a - b);
    serverOffsetMs = samples[Math.floor(samples.length / 2)];
  }
}
const serverNow = () => Date.now() + serverOffsetMs;

// ---------- views ----------
function showView(name) {
  $("view-lobby").hidden = name !== "lobby";
  $("view-room").hidden = name !== "room";
  $("view-tv").hidden = name !== "tv";
  document.body.classList.toggle("tv-mode", name === "tv");
  if (name === "lobby") {
    stopRoomTimers();
    renderLobby();
    clearInterval(lobbyTimer);
    lobbyTimer = setInterval(() => { if (!$("view-lobby").hidden) renderLobby(); }, 7000);
  } else {
    clearInterval(lobbyTimer);
  }
}
function roomLink(code, shareUrl = "") {
  const candidate = shareUrl || (room?.code === code ? room.shareUrl : "");
  if (candidate) {
    try { return new URL(candidate, location.origin).toString(); } catch { /* fall through */ }
  }
  return `${location.origin}/r/${code}`;
}
function drawQR(el, text, size = 168) {
  el.innerHTML = "";
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  if (window.QRCode) {
    try {
      new QRCode(el, { text, width: size, height: size, correctLevel: QRCode.CorrectLevel.Q });
      return;
    } catch { /* fall through */ }
  }
  const img = document.createElement("img");
  img.alt = `QR code for ${text}`;
  img.width = size;
  img.height = size;
  img.src = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&margin=12&data=${encodeURIComponent(text)}`;
  el.appendChild(img);
}

// ---------- lobby ----------
function renderRoomList() {
  const list = $("rooms-list");
  const filter = normRoomFilter($("room-filter-input")?.value || "");
  const rooms = lobbyRooms.filter((r) => {
    if (!filter) return true;
    const haystack = [r.name, r.code, r.hostNickname, r.nowPlaying?.title, r.nowPlaying?.artist]
      .join(" ").toLowerCase();
    return haystack.includes(filter);
  });
  if (!rooms.length) {
    list.innerHTML = `<p class="empty">${lobbyRooms.length ? "No active room matches that search." : "No rooms yet — be the first to start one."}</p>`;
    return;
  }
  list.innerHTML = rooms.map((r) => {
    const status = r.status === "ended"
      ? `<span class="pill ended">ENDED</span>`
      : r.hasNowPlaying ? `<span class="pill live">LIVE</span>` : `<span class="pill quiet">QUIET</span>`;
    const speakers = r.activeMemberCount ?? r.memberCount;
    const sub = r.status === "ended"
      ? `ended ${timeAgo(r.endedAt)}`
      : `${speakers} active speaker${speakers === 1 ? "" : "s"}${r.memberCount > speakers ? ` · ${r.memberCount} joined` : ""} · host ${esc(r.hostNickname || r.name)}`;
    const song = r.nowPlaying
      ? `<span class="room-song">♪ ${esc(r.nowPlaying.title)} · ${esc(r.nowPlaying.artist)} <span class="source-badge">${esc(sourceLabel(r.nowPlaying))}</span></span>`
      : `<span class="room-song muted">Waiting for a song</span>`;
    const art = r.nowPlaying?.artwork || PLACEHOLDER_ART;
    return `<article class="room-item" data-code="${esc(r.code)}">
      <img class="room-art" src="${esc(art)}" onerror="this.onerror=null;this.src=window.MESH_PLACEHOLDER" alt="" loading="lazy">
      <span class="room-main">
        <span class="room-title-row">${status}<span class="rn">${esc(r.name)}</span><span class="room-code">${esc(r.code)}</span></span>
        ${song}
        <span class="rm">${esc(sub)}${r.queueCount ? ` · ${r.queueCount} queued` : ""}</span>
      </span>
      <span class="room-actions">
        <button class="btn small primary" data-join-room="${esc(r.code)}" type="button" ${r.status === "ended" ? "disabled" : ""}>Join</button>
        <button class="btn small ghost" data-share-room="${esc(r.code)}" type="button">Share</button>
      </span>
    </article>`;
  }).join("");
  list.querySelectorAll(".room-item").forEach((card) =>
    card.addEventListener("click", (e) => {
      if (!e.target.closest("button")) joinRoom(card.dataset.code);
    }));
  list.querySelectorAll("[data-join-room]").forEach((b) =>
    b.addEventListener("click", () => joinRoom(b.dataset.joinRoom)));
  list.querySelectorAll("[data-share-room]").forEach((b) =>
    b.addEventListener("click", () => {
      const summary = lobbyRooms.find((r) => r.code === b.dataset.shareRoom);
      if (summary) shareInvite(summary);
    }));
}
function normRoomFilter(value) { return String(value || "").trim().toLowerCase(); }
async function renderLobby() {
  $("my-nickname").textContent = myNickname;
  try {
    const { rooms } = await api("/api/rooms");
    lobbyRooms = rooms || [];
    renderRoomList();
  } catch { /* offline: leave list as-is */ }
  try {
    const { history } = await api("/api/history");
    const el = $("history-list");
    el.innerHTML = (!history || history.length === 0)
      ? `<p class="empty">Nothing played yet.</p>`
      : history.map((h) => `<div class="h-row"><b>${esc(h.title)}</b><span>· ${esc(h.artist)}</span><span>· ${esc(h.room)}</span><span>· ${new Date(h.playedAt).toLocaleString()}</span></div>`).join("");
  } catch { /* ignore */ }
}

// ---------- search ----------
let searchTimer = null;
function bindSearch(input, resultsEl, onPick) {
  input.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = input.value.trim();
    if (q.length < 2) { resultsEl.innerHTML = ""; return; }
    searchTimer = setTimeout(async () => {
      try {
        const { tracks } = await api(`/api/search?q=${encodeURIComponent(q)}`);
        if (!tracks || tracks.length === 0) {
          resultsEl.innerHTML = `<p class="empty">No songs found for “${esc(q)}”.</p>`;
          return;
        }
        resultsEl.innerHTML = tracks.map((t, i) => `<button class="result-item" data-i="${i}">
          <img src="${esc(t.artwork || PLACEHOLDER_ART)}" onerror="this.onerror=null;this.src=window.MESH_PLACEHOLDER" alt="" loading="lazy">
          <span><span class="t">${esc(t.title)}</span><br><span class="a">${esc(t.artist)} · ${esc(t.album)}</span></span>
          <span class="prev">${t.source === "youtube" || t.source === "audius" ? esc(sourceLabel(t)) : "Find full song"}</span>
        </button>`).join("");
        resultsEl.querySelectorAll(".result-item").forEach((b) =>
          b.addEventListener("click", () => onPick(tracks[+b.dataset.i])));
      } catch { resultsEl.innerHTML = `<p class="empty">Search is unavailable right now.</p>`; }
    }, 300);
  });
}

// ---------- listen & identify ----------
function openListen(mode) {
  listenSession = { mode, match: null };
  $("listen-sheet").hidden = false;
  $("listen-result").hidden = true;
  $("btn-listen-play").hidden = true;
  $("listen-title").textContent = mode === "join" ? "Listening to find your room…" : "Listening…";
  $("listen-status").textContent = "Hold your phone near the music. Sampling 7 seconds.";
  startListening();
}
function closeListen() {
  const sess = listenSession;
  listenSession = null;
  if (sess) {
    if (sess.stopTimer) clearTimeout(sess.stopTimer);
    if (sess.raf) cancelAnimationFrame(sess.raf);
    try { if (sess.proc) sess.proc.disconnect(); } catch {}
    try { if (sess.sink) sess.sink.disconnect(); } catch {}
    if (sess.actx) sess.actx.close().catch(() => {});
    if (sess.stream) sess.stream.getTracks().forEach((t) => t.stop());
  }
  $("listen-sheet").hidden = true;
}
async function startListening() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    if (!listenSession) return;
    $("listen-status").textContent = "Microphone access was denied. You can still search for a song instead.";
    return;
  }
  // The user may have hit Cancel while the permission prompt was open.
  if (!listenSession) { stream.getTracks().forEach((t) => t.stop()); return; }
  listenSession.stream = stream;
  // Live waveform + raw PCM capture. AudD rejects the WebM/Opus clips
  // MediaRecorder produces in Chrome and Android, so we capture PCM and
  // encode a 16 kHz mono WAV, which AudD always accepts.
  try {
    const actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.resume) actx.resume().catch(() => {});
    const src = actx.createMediaStreamSource(stream);
    const analyser = actx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    listenSession.actx = actx;
    const canvas = $("listen-canvas");
    const ctx = canvas.getContext("2d");
    const data = new Uint8Array(analyser.frequencyBinCount);
    const draw = () => {
      if (!listenSession) return;
      analyser.getByteFrequencyData(data);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const w = canvas.width / data.length;
      for (let i = 0; i < data.length; i++) {
        const h = (data[i] / 255) * canvas.height;
        ctx.fillStyle = `hsl(${260 + i}, 80%, 60%)`;
        ctx.fillRect(i * w, canvas.height - h, w - 1, h);
      }
      listenSession.raf = requestAnimationFrame(draw);
    };
    draw();
    // ScriptProcessor is deprecated but works in every browser, including
    // Safari, which is what matters for a 7-second capture. It only fires
    // while connected downstream, so it feeds a zero-gain sink.
    const proc = actx.createScriptProcessor(4096, 1, 1);
    const sink = actx.createGain();
    sink.gain.value = 0;
    const chunks = [];
    proc.onaudioprocess = (e) => {
      if (!listenSession) return;
      chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    src.connect(proc);
    proc.connect(sink);
    sink.connect(actx.destination);
    listenSession.proc = proc;
    listenSession.sink = sink;
    listenSession.chunks = chunks;
    listenSession.sampleRate = actx.sampleRate;
  } catch {
    if (!listenSession) return;
    $("listen-status").textContent = "Couldn't start the microphone on this device. Search for the song instead.";
    return;
  }
  listenSession.stopTimer = setTimeout(() => finishListening(), 7000);
}
function encodeWav(chunks, sampleRate, targetRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const pcm = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { pcm.set(c, off); off += c.length; }
  // Resample to targetRate with linear interpolation.
  const ratio = sampleRate / targetRate;
  const outLen = Math.floor(total / ratio);
  const data = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, total - 1);
    const frac = pos - i0;
    const v = pcm[i0] * (1 - frac) + pcm[i1] * frac;
    data[i] = Math.max(-1, Math.min(1, v)) * 32767;
  }
  const buffer = new ArrayBuffer(44 + data.length * 2);
  const view = new DataView(buffer);
  const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + data.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i++) view.setInt16(44 + i * 2, data[i], true);
  return new Blob([buffer], { type: "audio/wav" });
}
async function finishListening() {
  const sess = listenSession;
  if (!sess) return;
  if (sess.stopTimer) clearTimeout(sess.stopTimer);
  if (sess.raf) cancelAnimationFrame(sess.raf);
  try { if (sess.proc) sess.proc.disconnect(); } catch {}
  try { if (sess.sink) sess.sink.disconnect(); } catch {}
  if (sess.actx) sess.actx.close().catch(() => {});
  if (sess.stream) sess.stream.getTracks().forEach((t) => t.stop());
  const chunks = sess.chunks || [];
  let samples = 0;
  for (const c of chunks) samples += c.length;
  if (samples < (sess.sampleRate || 44100)) {
    $("listen-status").textContent = "No audio was captured — check the microphone and try again, or search instead.";
    return;
  }
  $("listen-status").textContent = "Identifying…";
  const wav = encodeWav(chunks, sess.sampleRate || 44100, 16000);
  const form = new FormData();
  form.append("file", wav, "clip.wav");
  let res;
  try {
    const r = await fetch("/api/recognize", { method: "POST", body: form });
    res = await r.json();
  } catch {
    res = { ok: false, reason: "recognition_error" };
  }
  if (!listenSession) return;
  if (res.reason === "not_configured") {
    $("listen-status").textContent = "Recognition isn't set up on this server yet (no AudD key). Search for the song instead.";
    return;
  }
  if (!res.ok || !res.match) {
    $("listen-status").textContent = res.reason === "no_match"
      ? "Couldn't identify that song — try holding the phone closer to a speaker, or search instead."
      : `Recognition failed${res.detail ? ` (${res.detail})` : ""} — check your connection and try again, or search instead.`;
    return;
  }
  const m = res.match;
  listenSession.match = m;
  setArtwork($("listen-artwork"), m.artwork);
  $("listen-track").textContent = m.title;
  $("listen-artist").textContent = m.artist + (m.album ? ` · ${m.album}` : "");
  $("listen-heardat").textContent = m.timecode ? `Heard at ${m.timecode} in the song` : "";
  $("listen-result").hidden = false;
  $("listen-status").textContent = listenSession.mode === "join"
    ? "Found it. Tap below to join the room playing this song."
    : "Found it. Tap play to start the room in sync.";
  const btn = $("btn-listen-play");
  btn.textContent = listenSession.mode === "join" ? "🎧 Join room in sync" : "▶ Play in sync";
  btn.hidden = false;
}
async function resolvePlayableTrack(match) {
  let base = {
    trackId: `audd:${match.title.toLowerCase()}-${match.artist.toLowerCase()}`.replace(/[^a-z0-9:-]/g, ""),
    title: match.title,
    artist: match.artist,
    album: match.album || "",
    artwork: match.artwork || "",
    previewUrl: match.previewUrl || "",
    durationMs: match.durationMs || 0,
    playbackDurationMs: FALLBACK_PREVIEW_MS,
    trackUrl: match.appleMusicUrl || match.songLink || "",
    source: "preview",
    isPreview: true,
  };
  try {
    const { tracks } = await api(`/api/search?q=${encodeURIComponent(match.title + " " + match.artist)}`);
    const catalogue = tracks?.find((t) => {
      const titleOk = t.title.toLowerCase().includes(match.title.toLowerCase())
        || match.title.toLowerCase().includes(t.title.toLowerCase());
      const artistOk = t.artist.toLowerCase().includes(match.artist.toLowerCase())
        || match.artist.toLowerCase().includes(t.artist.toLowerCase());
      return titleOk && artistOk;
    });
    if (catalogue) {
      base = {
        ...catalogue,
        title: match.title,
        artist: match.artist,
        album: match.album || catalogue.album,
        artwork: match.artwork || catalogue.artwork,
        previewUrl: match.previewUrl || catalogue.previewUrl,
        durationMs: match.durationMs || catalogue.durationMs,
        trackUrl: match.appleMusicUrl || catalogue.trackUrl || match.songLink || "",
      };
    }
  } catch { /* AudD metadata may still resolve to a full source */ }
  const resolved = await resolveTrackForPlay(base, { announce: false });
  return resolved?.youtube?.videoId || resolved?.streamUrl || resolved?.previewUrl ? resolved : null;
}

async function listenPlayClicked() {
  const sess = listenSession;
  if (!sess?.match) return;
  soundUnlocked = true;
  toast("Finding the full song…", 9000);
  const track = await resolvePlayableTrack(sess.match);
  if (!track) { toast("Found the song, but no playable full source or preview is available for it."); return; }
  toast(sourceLabel(track) + ".");
  const heardAt = sess.match.timecodeSeconds ?? null;
  if (sess.mode === "start") {
    closeListen();
    await createRoomWithTrack(track, heardAt);
  } else {
    const res = await api("/api/rooms/match", {
      method: "POST",
      body: JSON.stringify({ title: sess.match.title, artist: sess.match.artist }),
    });
    if (res.ok && res.code) {
      closeListen();
      toast(`Synced — heard at ${sess.match.timecode || "0:00"} in the song.`);
      await joinRoom(res.code);
    } else {
      toast("No live room is playing that song right now. Start one instead?");
    }
  }
}

// ---------- rooms ----------
async function createRoomWithTrack(track, heardAt = null) {
  soundUnlocked = true;
  const res = await api("/api/rooms", { method: "POST", body: JSON.stringify({ nickname: myNickname }) });
  if (!res.room) { toast("Couldn't create the room. Try again."); return false; }
  myMember = res.member;
  storeMemberToken(res.room.code, myMember);
  const play = await api(`/api/rooms/${res.room.code}/play`, {
    method: "POST",
    body: JSON.stringify({ track, heardAt }),
  });
  if (!play.ok) { toast("Room created, but the song didn't start. Add it from the queue."); }
  await enterRoom(res.room.code);
  return true;
}
async function joinRoom(codeOrLink, opts = {}) {
  const code = extractRoomCode(codeOrLink);
  if (!code) {
    toast("Enter a room code or paste an invite link.");
    return false;
  }
  if (!opts.auto) soundUnlocked = true;
  const res = await api(`/api/rooms/${code}/join`, {
    method: "POST",
    body: JSON.stringify({ nickname: myNickname, memberToken: storedMemberToken(code) }),
  });
  if (!res.room) {
    toast(res.reason === "room_ended" ? "That room has ended." : "Couldn't join that room — check the code or link.");
    return false;
  }
  myMember = res.member;
  myNickname = res.member.nickname || myNickname;
  localStorage.setItem("mesh_nickname", myNickname);
  storeMemberToken(code, myMember);
  await enterRoom(code);
  if (opts.auto) toast(`You're in ${res.room.name}. Tap for sound when you're ready.`);
  return true;
}
async function enterRoom(code) {
  await estimateOffset();
  const { room: state } = await api(`/api/rooms/${code}`);
  if (!state) { toast("Room not found."); return; }
  applyState(state);
  showView("room");
  history.replaceState(null, "", `/r/${code}`);
  connectWs(code);
  loadRoomHistory(code);
  startDriftTimer();
  clearInterval(heartbeatTimer);
  const heartbeat = () => api(`/api/rooms/${code}/heartbeat`, { method: "POST" }).catch(() => {});
  heartbeat();
  heartbeatTimer = setInterval(heartbeat, 20000);
  if (!soundUnlocked) showSoundGate();
}
function stopYouTubePlayer() {
  try { ytPlayer?.pauseVideo?.(); } catch { /* ignore */ }
  $("yt-dock").hidden = true;
  document.body.classList.remove("has-yt-dock");
}
function stopRoomTimers() {
  if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
  clearInterval(pollTimer); pollTimer = null;
  clearInterval(driftTimer); driftTimer = null;
  clearInterval(heartbeatTimer); heartbeatTimer = null;
  clearInterval(wsPingTimer); wsPingTimer = null;
  clearInterval(offsetTimer); offsetTimer = null;
  audio.pause();
  stopYouTubePlayer();
  hideSoundGate();
  currentPlaybackKey = null;
  localFallbackPlaybackKey = null;
}
function connectWs(code) {
  clearInterval(pollTimer);
  clearInterval(wsPingTimer);
  const startPolling = () => {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (!room) return;
      const { room: state } = await api(`/api/rooms/${room.code}`);
      if (state) applyState(state);
    }, 3000);
  };
  try {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${code}&member=${myMember?.id || ""}`);
    ws.onopen = () => {
      clearInterval(wsPingTimer);
      wsPingTimer = setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 15000);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state" && msg.room) applyState(msg.room);
        if (msg.type === "member_removed" && msg.memberId === myMember?.id) {
          toast("You were removed from the room.");
          clearMemberToken(code);
          leaveRoomView();
        }
      } catch { /* ignore */ }
    };
    ws.onclose = () => {
      clearInterval(wsPingTimer);
      if (room?.code === code) startPolling();
    };
  } catch {
    startPolling();
  }
}
function leaveRoomView() {
  stopRoomTimers();
  myMember = null;
  room = null;
  history.replaceState(null, "", "/");
  showView("lobby");
}
async function loadRoomHistory(code) {
  try {
    const { history } = await api(`/api/rooms/${code}/history`);
    $("room-history").innerHTML = (!history || history.length === 0)
      ? `<p class="empty">No songs played yet in this room.</p>`
      : history.map((h) => `<div class="h-row"><b>${esc(h.title)}</b><span>· ${esc(h.artist)}</span><span>· ${new Date(h.playedAt).toLocaleTimeString()}</span></div>`).join("");
  } catch { /* ignore */ }
}

// ---------- rendering + sync ----------
function applyState(state) {
  const prevTrack = room?.nowPlaying?.track?.trackId;
  room = state;
  if (myMember) {
    const me = state.members?.find((m) => m.id === myMember.id);
    if (me) {
      myMember.isHost = !!me.isHost;
      myMember.nickname = me.nickname;
    }
  }
  renderRoom();
  const nextTrack = state.nowPlaying?.track?.trackId;
  if (prevTrack !== nextTrack && state.status === "live") loadRoomHistory(state.code);
  syncPlayback();
}
function renderRoom() {
  if (!room) return;
  const np = room.nowPlaying;
  $("room-name").textContent = room.name;
  const pill = $("room-status");
  if (room.status === "ended") { pill.textContent = "ENDED"; pill.className = "pill ended"; }
  else if (np) { pill.textContent = "LIVE"; pill.className = "pill live"; }
  else { pill.textContent = "QUIET"; pill.className = "pill quiet"; }
  $("member-count").textContent = `(${room.members.length})`;
  $("tv-room-name").textContent = room.name;
  $("tv-room-code").textContent = room.code;
  $("tv-code-big").textContent = room.code;
  $("tv-share-url").textContent = roomLink(room.code).replace(/^https?:\/\//, "");
  $("tv-member-count").textContent = room.members.length;

  // Now playing.
  if (np) {
    const t = np.track;
    setArtwork($("np-artwork"), t.artwork);
    setArtwork($("tv-artwork"), t.artwork);
    $("np-title").textContent = t.title;
    $("np-artist").textContent = `${t.artist}${t.album ? " · " + t.album : ""}`;
    const sourceDetail = t.source === "youtube" && t.youtube?.channel
      ? ` · ${t.youtube.channel}`
      : t.source === "audius" && t.audius?.artist
        ? ` · ${t.audius.artist}`
        : "";
    $("np-source").innerHTML = `<span class="source-badge">${esc(sourceLabel(t))}</span>${esc(sourceDetail)}${t.trackUrl ? ` <a href="${esc(t.trackUrl)}" target="_blank" rel="noopener">Open source ↗</a>` : ""}`;
    $("tv-title").textContent = t.title;
    $("tv-artist").textContent = `${t.artist}${t.album ? " · " + t.album : ""}`;
    const heard = $("np-heardat");
    if (np.heardAt != null) { heard.hidden = false; heard.textContent = `Synced from ${fmtClock(np.heardAt)} in the song`; }
    else heard.hidden = true;
    $("btn-pause").hidden = !!np.paused;
    $("btn-resume").hidden = !np.paused;
    $("tv-btn-pause").hidden = !!np.paused;
    $("tv-btn-resume").hidden = !np.paused;
  } else {
    setArtwork($("np-artwork"), "");
    setArtwork($("tv-artwork"), "");
    $("np-title").textContent = "Nothing playing yet";
    $("np-artist").textContent = "Add a track below, or tap play on a queued song.";
    $("np-source").textContent = "";
    $("tv-title").textContent = "Nothing playing yet";
    $("tv-artist").textContent = "";
    $("np-heardat").hidden = true;
    $("np-progress-fill").style.width = "0%";
    $("tv-progress-fill").style.width = "0%";
    $("np-time").textContent = "0:00 / 0:00";
  }

  // Host-only controls.
  const isHost = !!myMember?.isHost;
  document.querySelectorAll(".host-only").forEach((el) => { el.style.display = isHost ? "" : "none"; });

  // Members.
  $("members-list").innerHTML = room.members.map((m) => {
    const crown = m.isHost ? `<span class="crown">👑 host</span>` : "";
    const you = myMember && m.id === myMember.id ? `<span class="you">you</span>` : "";
    const presence = `<span class="presence ${m.active ? "active" : ""}" title="${m.active ? "Active now" : "Joined earlier"}"></span>`;
    let acts = "";
    if (isHost && myMember && m.id !== myMember.id) {
      acts = `<span class="acts">
        <button class="btn small ghost" data-delegate="${m.id}" type="button">Make host</button>
        <button class="btn small ghost" data-remove="${m.id}" type="button">Remove</button>
      </span>`;
    }
    return `<div class="member-row">${presence}<span class="nick">${esc(m.nickname)}</span>${crown}${you}${acts}</div>`;
  }).join("");
  $("tv-members").innerHTML = room.members.map((m) => `<div>${esc(m.nickname)}${m.isHost ? " 👑" : ""}</div>`).join("");
  document.querySelectorAll("[data-delegate]").forEach((b) => b.addEventListener("click", async () => {
    await api(`/api/rooms/${room.code}/delegate`, { method: "POST", body: JSON.stringify({ memberId: b.dataset.delegate }) });
    toast("Host rights delegated.");
  }));
  document.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
    await api(`/api/rooms/${room.code}/remove-member`, { method: "POST", body: JSON.stringify({ memberId: b.dataset.remove }) });
  }));

  // Queue.
  const playingId = np?.track?.trackId;
  $("queue-list").innerHTML = room.queue.length === 0
    ? `<p class="empty">Queue is empty — search above to add the first song.</p>`
    : room.queue.map((item, i) => {
        const t = item.track;
        let acts = "";
        if (isHost) {
          acts = `<span class="acts">
            ${i > 0 ? `<button data-move="${item.id}|-1" type="button">↑</button>` : ""}
            ${i < room.queue.length - 1 ? `<button data-move="${item.id}|1" type="button">↓</button>` : ""}
            <button data-playnow="${item.id}" type="button">▶</button>
            <button data-del="${item.id}" type="button">✕</button>
          </span>`;
        }
        return `<div class="queue-item ${t.trackId === playingId ? "playing" : ""}">
          <img src="${esc(t.artwork || PLACEHOLDER_ART)}" onerror="this.onerror=null;this.src=window.MESH_PLACEHOLDER" alt="" loading="lazy">
          <span><span class="t">${esc(t.title)}</span><br><span class="a">${esc(t.artist)} · ${esc(sourceLabel(t))} · ${fmtClock(trackDurationSec(t))}</span></span>${acts}
        </div>`;
      }).join("");
  document.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    await api(`/api/rooms/${room.code}/queue/${b.dataset.del}`, { method: "DELETE" });
  }));
  document.querySelectorAll("[data-playnow]").forEach((b) => b.addEventListener("click", async () => {
    const item = room.queue.find((q) => q.id === b.dataset.playnow);
    if (item) {
      soundUnlocked = true;
      if (item.track.source === "preview") toast("Finding the full song…", 9000);
      await api(`/api/rooms/${room.code}/play`, { method: "POST", body: JSON.stringify({ track: item.track }) });
    }
  }));
  document.querySelectorAll("[data-move]").forEach((b) => b.addEventListener("click", async () => {
    const [id, dir] = b.dataset.move.split("|");
    const order = room.queue.map((q) => q.id);
    const idx = order.indexOf(id);
    const swap = idx + parseInt(dir, 10);
    if (idx < 0 || swap < 0 || swap >= order.length) return;
    [order[idx], order[swap]] = [order[swap], order[idx]];
    await api(`/api/rooms/${room.code}/queue/reorder`, { method: "POST", body: JSON.stringify({ order }) });
  }));

  // Share panel: QR always encodes the canonical direct-room URL.
  const code = room.code;
  const link = roomLink(code);
  if ($("share-code").textContent !== code || $("share-link-text").textContent !== link) {
    $("share-code").textContent = code;
    const shareLink = $("share-link-text");
    shareLink.textContent = link;
    shareLink.href = link;
    drawQR($("share-qr"), link, 168);
    drawQR($("tv-qr"), link, 180);
    $("qr-modal-room").textContent = code;
    const modalLink = $("qr-modal-link");
    modalLink.textContent = link;
    modalLink.href = link;
    drawQR($("qr-modal-code"), link, Math.min(280, Math.max(200, window.innerWidth - 72)));
  }
}
function expectedPosition() {
  const np = room?.nowPlaying;
  if (!np) return 0;
  const duration = nowPlayingDurationSec(np);
  if (np.paused) return Math.min(np.pausedPos || 0, duration);
  return Math.min(Math.max((serverNow() - np.startedAt) / 1000, 0), duration);
}
function playbackKeyFor(np) {
  const t = np?.track || {};
  return [t.trackId, t.source, t.youtube?.videoId || t.streamUrl || t.previewUrl].join("|");
}
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    const timer = setTimeout(() => reject(new Error("YouTube player timed out")), 12000);
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer);
      if (previous) previous();
      resolve(window.YT);
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      reject(new Error("YouTube player could not load"));
    };
    document.head.appendChild(script);
  }).catch((e) => {
    ytApiPromise = null;
    throw e;
  });
  return ytApiPromise;
}
async function ensureYouTubePlayer() {
  if (ytPlayer) return ytPlayer;
  if (ytPlayerPromise) return ytPlayerPromise;
  ytPlayerPromise = (async () => {
    const YT = await loadYouTubeApi();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("YouTube player timed out")), 12000);
      ytPlayer = new YT.Player("yt-player", {
        width: "100%",
        height: "100%",
        playerVars: {
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          enablejsapi: 1,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            clearTimeout(timer);
            resolve();
          },
          onStateChange: onYouTubeStateChange,
          onError: onYouTubeError,
        },
      });
    });
    return ytPlayer;
  })().catch((e) => {
    ytPlayerPromise = null;
    ytPlayer = null;
    throw e;
  });
  return ytPlayerPromise;
}
function onYouTubeStateChange(event) {
  ytPlayerState = event.data;
  const np = room?.nowPlaying;
  if (!np || np.track?.source !== "youtube") return;
  if (ytPlayerState === 1) {
    if (soundUnlocked) hideSoundGate();
    else showSoundGate();
  }
  if (ytPlayerState === 0 && myMember?.isHost) {
    api(`/api/rooms/${room.code}/ended`, {
      method: "POST",
      body: JSON.stringify({ trackId: np.track.trackId, startedAt: np.startedAt }),
    }).catch(() => {});
  }
}
async function onYouTubeError(event) {
  const np = room?.nowPlaying;
  const videoId = np?.track?.youtube?.videoId;
  if (!np || !videoId || ytErrorHandlingFor === videoId) return;
  ytErrorHandlingFor = videoId;
  toast("That YouTube source can't play here — finding another full-song source…", 7000);
  try {
    const res = await api(`/api/rooms/${room.code}/source-failed`, {
      method: "POST",
      body: JSON.stringify({ trackId: np.track.trackId, videoId, reason: event?.data }),
    });
    if (res.room) applyState(res.room);
    else if (res.track) {
      np.track = res.track;
      syncPlayback();
    }
    if (res.track) toast(sourceLabel(res.track) + ".");
  } catch {
    localFallbackPlaybackKey = playbackKeyFor(np);
    syncPlayback();
  } finally {
    setTimeout(() => {
      if (ytErrorHandlingFor === videoId) ytErrorHandlingFor = null;
    }, 5000);
  }
}
async function syncYouTube(np, expected, key) {
  const track = np.track;
  const videoId = track.youtube.videoId;
  $("yt-dock").hidden = false;
  document.body.classList.add("has-yt-dock");
  $("yt-dock-label").textContent = `Full song · YouTube${track.youtube.channel ? ` · ${track.youtube.channel}` : ""}`;
  $("yt-open-link").href = track.youtube.url || `https://www.youtube.com/watch?v=${videoId}`;
  let player;
  try {
    player = await ensureYouTubePlayer();
  } catch {
    if (currentPlaybackKey === key) {
      toast("YouTube player could not load — using the preview fallback on this device.");
      localFallbackPlaybackKey = key;
      syncPlayback();
    }
    return;
  }
  if (currentPlaybackKey !== key || room?.nowPlaying?.track?.youtube?.videoId !== videoId) return;
  try {
    if (ytLoadedVideoId !== videoId) {
      ytLoadedVideoId = videoId;
      if (np.paused) player.cueVideoById({ videoId, startSeconds: expected });
      else player.loadVideoById({ videoId, startSeconds: expected });
      ytLastSeekAt = Date.now();
    } else {
      const current = Number(player.getCurrentTime?.() || 0);
      if (Math.abs(current - expected) > 0.9 && Date.now() - ytLastSeekAt > 1500) {
        player.seekTo(expected, true);
        ytLastSeekAt = Date.now();
      }
    }
    if (soundUnlocked) {
      player.unMute?.();
      player.setVolume?.(100);
    } else {
      player.mute?.();
      showSoundGate();
    }
    if (np.paused) player.pauseVideo?.();
    else player.playVideo?.();
  } catch {
    /* The drift timer will retry; onError handles unplayable videos. */
  }
}
function syncAudioElement(np, expected) {
  stopYouTubePlayer();
  const src = np.track.streamUrl || np.track.previewUrl;
  if (!src) {
    audio.pause();
    return;
  }
  if (audio.dataset.src !== src) {
    audio.dataset.src = src;
    audio.src = src;
    audio.currentTime = Math.min(expected, Math.max(0, trackDurationSec(np.track) - 0.1));
    audio.playbackRate = 1;
  }
  if (np.paused) {
    audio.pause();
    if (Math.abs(audio.currentTime - (np.pausedPos || 0)) > 0.5) audio.currentTime = np.pausedPos || 0;
    hideSoundGate();
  } else {
    if (Math.abs(audio.currentTime - expected) > 0.6) audio.currentTime = expected;
    audio.play().then(() => {
      // The browser allowed audible playback, so no sound gate is needed.
      soundUnlocked = true;
      hideSoundGate();
    }).catch(() => showSoundGate());
  }
}
function syncPlayback() {
  const np = room?.nowPlaying;
  if (!np || room.status === "ended") {
    audio.pause();
    stopYouTubePlayer();
    hideSoundGate();
    currentPlaybackKey = null;
    return;
  }
  const key = playbackKeyFor(np);
  if (currentPlaybackKey !== key) {
    currentPlaybackKey = key;
    if (localFallbackPlaybackKey && localFallbackPlaybackKey !== key) localFallbackPlaybackKey = null;
  }
  const expected = expectedPosition();
  const useYouTube = np.track?.source === "youtube" && np.track?.youtube?.videoId && localFallbackPlaybackKey !== key;
  if (useYouTube) {
    audio.pause();
    syncYouTube(np, expected, key);
  } else {
    syncAudioElement(np, expected);
  }
}
function startDriftTimer() {
  clearInterval(driftTimer);
  driftTimer = setInterval(() => {
    if (!room || ($("view-room").hidden && $("view-tv").hidden)) return;
    const np = room.nowPlaying;
    if (!np) return;
    const pos = expectedPosition();
    const duration = nowPlayingDurationSec(np);
    const pct = duration ? Math.min(100, (pos / duration) * 100) : 0;
    $("np-progress-fill").style.width = `${pct}%`;
    $("tv-progress-fill").style.width = `${pct}%`;
    $("np-time").textContent = `${fmtClock(pos)} / ${fmtClock(duration)} · ${sourceLabel(np.track)}`;
    if (np.paused) return;
    if (np.track?.source === "youtube" && localFallbackPlaybackKey !== playbackKeyFor(np)) {
      if (ytPlayer && ytLoadedVideoId === np.track.youtube?.videoId) {
        try {
          const current = Number(ytPlayer.getCurrentTime?.() || 0);
          if (Math.abs(current - pos) > 0.9 && Date.now() - ytLastSeekAt > 2500) {
            ytPlayer.seekTo(pos, true);
            ytLastSeekAt = Date.now();
          }
          if (![1, 3].includes(ytPlayerState)) {
            if (!soundUnlocked) ytPlayer.mute?.();
            ytPlayer.playVideo?.();
            if (!soundUnlocked) showSoundGate();
          }
        } catch { /* retry next tick */ }
      }
      return;
    }
    if (!audio.paused && audio.src) {
      const diff = pos - audio.currentTime;
      if (Math.abs(diff) > 0.6) {
        audio.currentTime = pos;
        audio.playbackRate = 1;
      } else if (Math.abs(diff) > 0.15) {
        audio.playbackRate = diff > 0 ? 1.03 : 0.97;
        setTimeout(() => { audio.playbackRate = 1; }, 2500);
      }
    }
  }, 1000);
  clearInterval(offsetTimer);
  offsetTimer = setInterval(() => { if (room) estimateOffset(); }, 30000);
}

// ---------- TV / display mode ----------
// The visualizer is purely procedural and never touches the <audio> element.
// Routing the element through Web Audio silences cross-origin audio:
// iTunes/Spotify previews do not expose CORS audio data, so once the
// element was routed through an analyser the sound cut out when entering
// display mode and never came back. The bars below are driven by the
// shared playback position instead, so they stay in sync with the music
// and entering or leaving display mode cannot interrupt playback.
let viz = { raf: null, resizeBound: false };
function startVisualizer() {
  const canvas = $("tv-visualizer");
  const ctx = canvas.getContext("2d");
  const resize = () => { canvas.width = canvas.clientWidth; canvas.height = canvas.clientHeight; };
  resize();
  if (!viz.resizeBound) {
    window.addEventListener("resize", resize);
    viz.resizeBound = true;
  }
  const draw = () => {
    if ($("view-tv").hidden) return;
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const t = expectedPosition();
    const bands = Array.from({ length: 64 }, (_, i) => {
      const beat = Math.max(0, Math.sin(t * 4 - i * 0.25));
      return Math.floor(30 + beat * 180 * (1 - i / 90) + Math.random() * 12);
    });
    const bw = w / bands.length;
    for (let i = 0; i < bands.length; i++) {
      const v = bands[i] / 255;
      const bh = v * h * 0.75;
      const hue = 265 + (i / bands.length) * 80;
      ctx.fillStyle = `hsla(${hue}, 85%, 60%, 0.85)`;
      ctx.fillRect(i * bw + 1, h - bh, bw - 2, bh);
    }
    viz.raf = requestAnimationFrame(draw);
  };
  draw();
}
function stopVisualizer() {
  if (viz.raf) cancelAnimationFrame(viz.raf);
  viz.raf = null;
}
// ---------- wire up ----------
$("my-nickname").textContent = myNickname;
setArtwork($("np-artwork"), "");
setArtwork($("tv-artwork"), "");
setArtwork($("listen-artwork"), "");
$("btn-new-nickname").addEventListener("click", () => {
  myNickname = genNickname();
  localStorage.setItem("mesh_nickname", myNickname);
  $("my-nickname").textContent = myNickname;
});
$("btn-listen-start").addEventListener("click", () => openListen("start"));
$("btn-listen-join").addEventListener("click", () => openListen("join"));
$("btn-search-start").addEventListener("click", () => {
  const p = $("search-panel");
  p.hidden = !p.hidden;
  if (!p.hidden) $("search-input").focus();
});
$("btn-join-code").addEventListener("click", () => joinRoom($("join-code-input").value));
$("join-code-input").addEventListener("keydown", (e) => { if (e.key === "Enter") joinRoom(e.target.value); });
$("join-code-input").addEventListener("paste", (e) => {
  const text = e.clipboardData?.getData("text") || "";
  const code = extractRoomCode(text);
  if (code && text.trim().length > 6) {
    e.preventDefault();
    $("join-code-input").value = code;
    joinRoom(code);
  }
});
$("room-filter-input").addEventListener("input", renderRoomList);
$("btn-listen-close").addEventListener("click", closeListen);
$("btn-listen-play").addEventListener("click", listenPlayClicked);
$("btn-leave").addEventListener("click", async () => {
  const code = room?.code;
  if (room && myMember) await api(`/api/rooms/${room.code}/leave`, { method: "POST" }).catch(() => {});
  clearMemberToken(code);
  leaveRoomView();
});
$("btn-end-room").addEventListener("click", async () => {
  if (!room) return;
  const code = room.code;
  await api(`/api/rooms/${room.code}/end`, { method: "POST" });
  clearMemberToken(code);
  leaveRoomView();
});
$("btn-share-room").addEventListener("click", () => {
  if (room) shareInvite({ code: room.code, name: room.name, shareUrl: room.shareUrl, nowPlaying: room.nowPlaying?.track });
});
$("btn-copy-link").addEventListener("click", () => {
  if (room) copyText(roomLink(room.code), "Invite link copied.");
});
$("btn-copy-code").addEventListener("click", () => {
  if (room) copyText(room.code, "Room code copied.");
});
$("share-qr-button").addEventListener("click", () => { $("qr-modal").hidden = false; });
$("btn-qr-modal-close").addEventListener("click", () => { $("qr-modal").hidden = true; });
$("qr-modal").addEventListener("click", (e) => {
  if (e.target === $("qr-modal")) $("qr-modal").hidden = true;
});
$("btn-qr-modal-share").addEventListener("click", () => {
  if (room) shareInvite({ code: room.code, name: room.name, shareUrl: room.shareUrl, nowPlaying: room.nowPlaying?.track });
});
$("btn-download-qr").addEventListener("click", () => {
  if (!room) return;
  const link = roomLink(room.code);
  const canvas = $("share-qr").querySelector("canvas");
  const img = $("share-qr").querySelector("img");
  const href = canvas?.toDataURL("image/png")
    || (img?.src?.startsWith("data:") ? img.src : "")
    || `https://api.qrserver.com/v1/create-qr-code/?size=768x768&margin=24&data=${encodeURIComponent(link)}`;
  const a = document.createElement("a");
  a.href = href;
  a.download = `mesh-room-${room.code}-qr.png`;
  a.target = "_blank";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast("QR code download started.");
});
$("sound-gate").addEventListener("click", unlockSound);
$("btn-tv-mode").addEventListener("click", () => {
  showView("tv");
  $("view-tv").dataset.theme = localStorage.getItem("mesh_tv_theme") || "neon";
  $("tv-theme-select").value = $("view-tv").dataset.theme;
  setTvLayout(localStorage.getItem("mesh_tv_layout") || "stage");
  startVisualizer();
});
$("btn-tv-exit").addEventListener("click", () => { stopVisualizer(); showView("room"); });
$("tv-theme-select").addEventListener("change", (e) => {
  $("view-tv").dataset.theme = e.target.value;
  localStorage.setItem("mesh_tv_theme", e.target.value);
});
const TV_LAYOUTS = ["stage", "split", "minimal"];
function setTvLayout(layout) {
  if (!TV_LAYOUTS.includes(layout)) layout = "stage";
  $("view-tv").dataset.layout = layout;
  $("tv-layout-select").value = layout;
  localStorage.setItem("mesh_tv_layout", layout);
}
$("tv-layout-select").addEventListener("change", (e) => setTvLayout(e.target.value));
$("btn-tv-layout").addEventListener("click", () => {
  const cur = $("view-tv").dataset.layout || "stage";
  setTvLayout(TV_LAYOUTS[(TV_LAYOUTS.indexOf(cur) + 1) % TV_LAYOUTS.length]);
});
const pauseRoom = () => { soundUnlocked = true; if (room) api(`/api/rooms/${room.code}/pause`, { method: "POST" }); };
const resumeRoom = () => { unlockSound(); if (room) api(`/api/rooms/${room.code}/resume`, { method: "POST" }); };
const skipRoom = () => { soundUnlocked = true; if (room) api(`/api/rooms/${room.code}/skip`, { method: "POST" }); };
$("btn-pause").addEventListener("click", pauseRoom);
$("tv-btn-pause").addEventListener("click", pauseRoom);
$("btn-resume").addEventListener("click", resumeRoom);
$("tv-btn-resume").addEventListener("click", resumeRoom);
$("btn-skip").addEventListener("click", skipRoom);
$("tv-btn-skip").addEventListener("click", skipRoom);
$("np-artwork").addEventListener("click", unlockSound);
$("tv-artwork").addEventListener("click", unlockSound);

bindSearch($("search-input"), $("search-results"), async (track) => {
  soundUnlocked = true;
  $("search-panel").hidden = true;
  $("search-input").value = "";
  $("search-results").innerHTML = "";
  const resolved = await resolveTrackForPlay(track);
  await createRoomWithTrack(resolved);
});
bindSearch($("queue-search-input"), $("queue-search-results"), async (track) => {
  if (!room) return;
  soundUnlocked = true;
  const resolved = await resolveTrackForPlay(track);
  const queued = await api(`/api/rooms/${room.code}/queue`, { method: "POST", body: JSON.stringify({ track: resolved }) });
  $("queue-search-input").value = "";
  $("queue-search-results").innerHTML = "";
  const finalTrack = queued.track || resolved;
  if (!room.nowPlaying && myMember?.isHost) {
    await api(`/api/rooms/${room.code}/play`, { method: "POST", body: JSON.stringify({ track: finalTrack }) });
  } else {
    toast(`Added to the queue · ${sourceLabel(finalTrack)}.`);
  }
});

// Direct invite landing: /r/CODE (QR + share links), /join/CODE, and the
// legacy ?room=CODE form all open the functional room immediately. No MESH
// account or prior visit is required; one tap may still be needed for sound.
showView("lobby");
const deepCode = extractRoomCode(location.pathname) || extractRoomCode(location.search);
if (deepCode) {
  $("join-code-input").value = deepCode;
  toast(`Joining room ${deepCode}…`, 9000);
  setTimeout(async () => {
    const joined = await joinRoom(deepCode, { auto: true });
    if (!joined) {
      history.replaceState(null, "", "/");
      renderLobby();
    }
  }, 150);
}
