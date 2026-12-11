// MESH frontend: lobby, rooms, listen-and-ID, synced playback, TV mode.
const $ = (id) => document.getElementById(id);
const PREVIEW_MS = 30000;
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
let currentTrackKey = null;
let listenSession = null;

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
  if (name === "lobby") {
    stopRoomTimers();
    renderLobby();
    clearInterval(lobbyTimer);
    lobbyTimer = setInterval(() => { if (!$("view-lobby").hidden) renderLobby(); }, 15000);
  } else {
    clearInterval(lobbyTimer);
  }
}
function roomLink(code) { return `${location.origin}/?room=${code}`; }
function drawQR(el, text) {
  el.innerHTML = "";
  if (window.QRCode) {
    try { new QRCode(el, { text, width: 120, height: 120, correctLevel: QRCode.CorrectLevel.M }); return; }
    catch { /* fall through */ }
  }
  el.textContent = text;
}

// ---------- lobby ----------
async function renderLobby() {
  $("my-nickname").textContent = myNickname;
  try {
    const { rooms } = await api("/api/rooms");
    const list = $("rooms-list");
    if (!rooms || rooms.length === 0) {
      list.innerHTML = `<p class="empty">No rooms yet — be the first to start one.</p>`;
    } else {
      list.innerHTML = rooms.map((r) => {
        const status = r.status === "ended"
          ? `<span class="pill ended">ENDED</span>`
          : r.hasNowPlaying ? `<span class="pill live">LIVE</span>` : `<span class="pill quiet">QUIET</span>`;
        const sub = r.status === "ended"
          ? `ended ${timeAgo(r.endedAt)}`
          : `${r.memberCount} speaker${r.memberCount === 1 ? "" : "s"} · ${r.hasNowPlaying ? "playing now" : "waiting for a song"}`;
        return `<button class="room-item" data-code="${esc(r.code)}" ${r.status === "ended" ? "disabled" : ""}>
          <span>${status}</span>
          <span><span class="rn">${esc(r.name)}</span><br><span class="rm">${esc(sub)}</span></span>
          <span class="sp">${esc(r.code)}</span>
        </button>`;
      }).join("");
      list.querySelectorAll(".room-item").forEach((b) =>
        b.addEventListener("click", () => joinRoom(b.dataset.code)));
    }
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
          <span class="prev">30s preview</span>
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
  if (match.previewUrl) {
    return {
      trackId: `audd:${match.title.toLowerCase()}-${match.artist.toLowerCase()}`.replace(/[^a-z0-9:-]/g, ""),
      title: match.title, artist: match.artist, album: match.album || "",
      artwork: match.artwork || "", previewUrl: match.previewUrl, durationMs: 30000,
      trackUrl: match.appleMusicUrl || match.songLink || "", isPreview: true,
    };
  }
  // No preview from AudD: find the same song in the catalogue for a playable preview.
  try {
    const { tracks } = await api(`/api/search?q=${encodeURIComponent(match.title + " " + match.artist)}`);
    if (tracks && tracks.length) return tracks[0];
  } catch { /* ignore */ }
  return null;
}

async function listenPlayClicked() {
  const sess = listenSession;
  if (!sess?.match) return;
  const track = await resolvePlayableTrack(sess.match);
  if (!track) { toast("Found the song, but no playable preview is available for it."); return; }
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
  const res = await api("/api/rooms", { method: "POST", body: JSON.stringify({ nickname: myNickname }) });
  if (!res.room) { toast("Couldn't create the room. Try again."); return; }
  myMember = res.member;
  const play = await api(`/api/rooms/${res.room.code}/play`, {
    method: "POST",
    body: JSON.stringify({ track, heardAt }),
  });
  if (!play.ok) { toast("Room created, but the song didn't start. Add it from the queue."); }
  await enterRoom(res.room.code);
}
async function joinRoom(code) {
  code = String(code || "").trim().toUpperCase();
  if (!code) return;
  const res = await api(`/api/rooms/${code}/join`, { method: "POST", body: JSON.stringify({ nickname: myNickname }) });
  if (!res.room) {
    toast(res.reason === "room_ended" ? "That room has ended." : "Couldn't join that room — check the code.");
    return;
  }
  myMember = res.member;
  await enterRoom(code);
}
async function enterRoom(code) {
  await estimateOffset();
  const { room: state } = await api(`/api/rooms/${code}`);
  if (!state) { toast("Room not found."); return; }
  applyState(state);
  showView("room");
  connectWs(code);
  loadRoomHistory(code);
  startDriftTimer();
}
function stopRoomTimers() {
  if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
  clearInterval(pollTimer); pollTimer = null;
  clearInterval(driftTimer); driftTimer = null;
  audio.pause();
  currentTrackKey = null;
}
function connectWs(code) {
  clearInterval(pollTimer);
  try {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${code}&member=${myMember?.id || ""}`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state" && msg.room) applyState(msg.room);
        if (msg.type === "member_removed" && msg.memberId === myMember?.id) {
          toast("You were removed from the room.");
          leaveRoomView();
        }
      } catch { /* ignore */ }
    };
    ws.onclose = () => {
      // Fall back to polling so the room still updates.
      pollTimer = setInterval(async () => {
        if (!room) return;
        const { room: state } = await api(`/api/rooms/${room.code}`);
        if (state) applyState(state);
      }, 3000);
    };
  } catch {
    pollTimer = setInterval(async () => {
      if (!room) return;
      const { room: state } = await api(`/api/rooms/${room.code}`);
      if (state) applyState(state);
    }, 3000);
  }
}
function leaveRoomView() {
  stopRoomTimers();
  myMember = null;
  room = null;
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
  renderRoom();
  const nextTrack = state.nowPlaying?.track?.trackId;
  if (prevTrack !== nextTrack && state.status === "live") loadRoomHistory(state.code);
  syncAudio();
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
  $("tv-member-count").textContent = room.members.length;

  // Now playing.
  if (np) {
    const t = np.track;
    setArtwork($("np-artwork"), t.artwork);
    setArtwork($("tv-artwork"), t.artwork);
    $("np-title").textContent = t.title;
    $("np-artist").textContent = `${t.artist}${t.album ? " · " + t.album : ""}`;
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
    $("tv-title").textContent = "Nothing playing yet";
    $("tv-artist").textContent = "";
    $("np-heardat").hidden = true;
    $("np-progress-fill").style.width = "0%";
    $("tv-progress-fill").style.width = "0%";
    $("np-time").textContent = "0:00 / 0:30 · preview";
  }

  // Host-only controls.
  const isHost = !!myMember?.isHost;
  document.querySelectorAll(".host-only").forEach((el) => { el.style.display = isHost ? "" : "none"; });

  // Members.
  $("members-list").innerHTML = room.members.map((m) => {
    const crown = m.isHost ? `<span class="crown">👑 host</span>` : "";
    const you = myMember && m.id === myMember.id ? `<span class="you">you</span>` : "";
    let acts = "";
    if (isHost && myMember && m.id !== myMember.id) {
      acts = `<span class="acts">
        <button class="btn small ghost" data-delegate="${m.id}" type="button">Make host</button>
        <button class="btn small ghost" data-remove="${m.id}" type="button">Remove</button>
      </span>`;
    }
    return `<div class="member-row"><span class="nick">${esc(m.nickname)}</span>${crown}${you}${acts}</div>`;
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
          <span><span class="t">${esc(t.title)}</span><br><span class="a">${esc(t.artist)}</span></span>${acts}
        </div>`;
      }).join("");
  document.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    await api(`/api/rooms/${room.code}/queue/${b.dataset.del}`, { method: "DELETE" });
  }));
  document.querySelectorAll("[data-playnow]").forEach((b) => b.addEventListener("click", async () => {
    const item = room.queue.find((q) => q.id === b.dataset.playnow);
    if (item) await api(`/api/rooms/${room.code}/play`, { method: "POST", body: JSON.stringify({ track: item.track }) });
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

  // Share panel (redraw QR only when the code changes).
  const code = room.code;
  if ($("share-code").textContent !== code) {
    $("share-code").textContent = code;
    $("share-link-text").textContent = roomLink(code);
    drawQR($("share-qr"), roomLink(code));
    drawQR($("tv-qr"), roomLink(code));
  }
}
function expectedPosition() {
  const np = room?.nowPlaying;
  if (!np) return 0;
  if (np.paused) return Math.min(np.pausedPos || 0, PREVIEW_MS / 1000);
  return Math.min(Math.max((serverNow() - np.startedAt) / 1000, 0), PREVIEW_MS / 1000);
}
function syncAudio() {
  const np = room?.nowPlaying;
  if (!np || room.status === "ended") {
    audio.pause();
    currentTrackKey = null;
    return;
  }
  const key = np.track.trackId;
  if (currentTrackKey !== key) {
    currentTrackKey = key;
    audio.src = np.track.previewUrl;
    audio.currentTime = 0;
    audio.playbackRate = 1;
  }
  if (np.paused) {
    audio.pause();
    if (Math.abs(audio.currentTime - (np.pausedPos || 0)) > 0.5) audio.currentTime = np.pausedPos || 0;
  } else {
    const expected = expectedPosition();
    if (Math.abs(audio.currentTime - expected) > 0.6) audio.currentTime = expected;
    audio.play().catch(() => toast("Tap the album art to enable sound."));
  }
}
function startDriftTimer() {
  clearInterval(driftTimer);
  driftTimer = setInterval(() => {
    if (!room || $("view-room").hidden && $("view-tv").hidden) return;
    const np = room.nowPlaying;
    if (!np) return;
    // Progress bar.
    const pos = expectedPosition();
    const pct = Math.min(100, (pos / (PREVIEW_MS / 1000)) * 100);
    $("np-progress-fill").style.width = `${pct}%`;
    $("tv-progress-fill").style.width = `${pct}%`;
    $("np-time").textContent = `${fmtClock(pos)} / 0:30 · preview`;
    // Drift correction: small errors get a gentle playback-rate nudge, big ones snap.
    if (!np.paused && !audio.paused && audio.src) {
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
  // Re-estimate the server clock offset every 30 seconds.
  setInterval(() => { if (room) estimateOffset(); }, 30000);
}

// ---------- TV / display mode ----------
// The visualizer is purely procedural and never touches the <audio> element.
// Routing the element through Web Audio silences cross-origin previews:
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
$("btn-listen-close").addEventListener("click", closeListen);
$("btn-listen-play").addEventListener("click", listenPlayClicked);
$("btn-leave").addEventListener("click", async () => {
  if (room && myMember) await api(`/api/rooms/${room.code}/leave`, { method: "POST" }).catch(() => {});
  leaveRoomView();
});
$("btn-end-room").addEventListener("click", async () => {
  if (!room) return;
  await api(`/api/rooms/${room.code}/end`, { method: "POST" });
  leaveRoomView();
});
$("btn-copy-link").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(roomLink(room.code)); toast("Invite link copied."); }
  catch { toast(roomLink(room.code)); }
});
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
const pauseRoom = () => { if (room) api(`/api/rooms/${room.code}/pause`, { method: "POST" }); };
const resumeRoom = () => { if (room) api(`/api/rooms/${room.code}/resume`, { method: "POST" }); };
const skipRoom = () => { if (room) api(`/api/rooms/${room.code}/skip`, { method: "POST" }); };
$("btn-pause").addEventListener("click", pauseRoom);
$("tv-btn-pause").addEventListener("click", pauseRoom);
$("btn-resume").addEventListener("click", resumeRoom);
$("tv-btn-resume").addEventListener("click", resumeRoom);
$("btn-skip").addEventListener("click", skipRoom);
$("tv-btn-skip").addEventListener("click", skipRoom);
$("np-artwork").addEventListener("click", () => audio.play().catch(() => {}));
$("tv-artwork").addEventListener("click", () => audio.play().catch(() => {}));

bindSearch($("search-input"), $("search-results"), async (track) => {
  $("search-panel").hidden = true;
  $("search-input").value = "";
  $("search-results").innerHTML = "";
  await createRoomWithTrack(track);
});
bindSearch($("queue-search-input"), $("queue-search-results"), async (track) => {
  if (!room) return;
  await api(`/api/rooms/${room.code}/queue`, { method: "POST", body: JSON.stringify({ track }) });
  $("queue-search-input").value = "";
  $("queue-search-results").innerHTML = "";
  if (!room.nowPlaying && myMember?.isHost) {
    await api(`/api/rooms/${room.code}/play`, { method: "POST", body: JSON.stringify({ track }) });
  } else {
    toast("Added to the queue.");
  }
});

// Deep link: ?room=CODE auto-joins.
showView("lobby");
const params = new URLSearchParams(location.search);
const deepCode = (params.get("room") || "").toUpperCase();
if (deepCode) {
  setTimeout(async () => {
    const { room: state } = await api(`/api/rooms/${deepCode}`);
    if (state && state.status === "live") await joinRoom(deepCode);
    else toast("That room is no longer live.");
  }, 300);
}
