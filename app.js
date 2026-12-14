import { FORMATS, escapeHtml, prettyDuration, render, renderHtmlBody, renderPlain, slugify } from "./format.js";

const SR = 16000;                 // Whisper's sample rate
const WINDOW = 30 * SR;           // Whisper hears at most 30 s at a time
const MIN_ADVANCE = 5 * SR;       // always move forward at least this much per window
const SILENCE_RMS = 0.003;        // skip windows quieter than this (Whisper invents text on silence)
const STORE_KEY = "lecture-transcript-builder:v1";

const $ = (id) => document.getElementById(id);
const els = {
  title: $("title"), course: $("course"),
  recordBtn: $("record-btn"), recordStatus: $("record-status"),
  progress: $("progress"), progressFill: $("progress-fill"), progressText: $("progress-text"),
  fileBtn: $("file-btn"), fileInput: $("file-input"), dropZone: $("drop-zone"),
  model: $("model"), modelNote: $("model-note"), modelPill: $("model-pill"),
  copyBtn: $("copy-btn"), copyHtmlBtn: $("copy-html-btn"), format: $("format"), downloadBtn: $("download-btn"),
  timestamps: $("timestamps"), audioBtn: $("audio-btn"), redoBtn: $("redo-btn"), newBtn: $("new-btn"),
  preview: $("preview"), stats: $("transcript-stats"),
  browserWarning: $("browser-warning"), errorBanner: $("error-banner"),
  restoreBanner: $("restore-banner"), restoreDismiss: $("restore-dismiss"),
};

// ------------------------------------------------------------------ state

let segments = [];          // committed {start, end, text}, seconds from lecture start

// Audio not yet committed to the transcript. bufStart is the absolute sample
// index of its first sample. Each Whisper pass reads up to 30 s from here; we
// keep every finished sentence and start the next pass where the last
// (possibly cut-off) sentence began, so no words are lost at window edges.
let bufPieces = [];
let bufLen = 0;
let bufStart = 0;
let inputEnded = true;      // no more audio is coming (recording stopped / file fully read)
let inFlight = null;        // window currently being transcribed
let nextId = 1;
let job = null;             // {start, total} sample range of a file / re-transcribe run, for the progress bar

let audioPieces = [];       // Int16Array copy of everything captured (for Save audio / Re-transcribe)
let audioSamples = 0;
let capture = null;         // {stream, ctx, node}
let stopping = false;
let lastStatusSecond = -1;

let worker = null;
let modelReady = false;
let modelKey = "";
let device = "wasm";

// ------------------------------------------------------------------ helpers

function showError(message) {
  els.errorBanner.textContent = message;
  els.errorBanner.classList.remove("hidden");
}
function clearError() { els.errorBanner.classList.add("hidden"); }

function clock(seconds) {
  const s = Math.floor(seconds);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${Math.floor(s / 60)}:${ss}`;
}

function rms(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, arr.length));
}

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function storedAudioAsFloat() {
  const out = new Float32Array(audioSamples);
  let pos = 0;
  for (const p of audioPieces) {
    for (let i = 0; i < p.length; i++) out[pos + i] = p[i] / 0x8000;
    pos += p.length;
  }
  return out;
}

function lectureInfo() {
  const title = els.title.value.trim() || "Lecture transcript";
  const duration = Math.max((bufStart + bufLen) / SR, segments.length ? segments[segments.length - 1].end : 0);
  const bits = [els.course.value.trim(), new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })];
  const dur = prettyDuration(duration);
  if (dur) bits.push(dur);
  return { title, meta: bits.filter(Boolean).join(" · "), segments };
}

function isWorking() { return !!capture || !!inFlight || bufLen > 0; }

// ------------------------------------------------------------------ model

function modelChoice() { return els.model.value; }

async function pickDevice() {
  try {
    if (navigator.gpu && await navigator.gpu.requestAdapter()) return "webgpu";
  } catch { /* fall through */ }
  return "wasm";
}

function setPill(text, cls = "") {
  els.modelPill.textContent = text;
  els.modelPill.className = `pill ${cls}`.trim();
}

const downloads = new Map();
function onProgress(p) {
  if (p.status === "progress" && p.total) {
    downloads.set(p.file, { loaded: p.loaded, total: p.total });
    let loaded = 0, total = 0;
    for (const d of downloads.values()) { loaded += d.loaded; total += d.total; }
    const mb = (n) => Math.round(n / 1e6);
    setPill(`Downloading model ${mb(loaded)} / ${mb(total)} MB`);
  }
}

function loadModel() {
  const choice = modelChoice();
  const key = `${choice}|${device}`;
  if (key === modelKey && worker) return;
  modelReady = false;
  modelKey = key;
  downloads.clear();
  setPill("Loading speech model…");
  if (!worker) {
    worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    worker.onmessage = onWorkerMessage;
    worker.onerror = (e) => showError(`Speech model failed to start: ${e.message || "unknown error"}`);
  }
  worker.postMessage({ type: "load", model: choice, device });
}

function onWorkerMessage(event) {
  const msg = event.data;
  if (msg.type === "progress") {
    onProgress(msg.data);
  } else if (msg.type === "ready") {
    modelReady = true;
    updateModelNote();
    pump();
  } else if (msg.type === "result") {
    onResult(msg);
  } else if (msg.type === "error") {
    if (msg.stage === "load") {
      if (device === "webgpu") {
        // Some GPUs/drivers can't run it; retry on the CPU.
        device = "wasm";
        modelKey = "";
        worker.terminate();
        worker = null;
        loadModel();
        return;
      }
      setPill("Model failed");
      showError(`Could not load the speech model: ${msg.message}. Check your internet connection and reload the page.`);
    } else {
      const w = inFlight;
      inFlight = null;
      showError(`Part of the audio near ${clock(w ? w.offset : 0)} could not be transcribed (${msg.message}). Continuing with the rest.`);
      if (w) advance(w.samples);
      pump();
    }
  }
}

function updateModelNote() {
  const notes = {
    tiny: "About 40 MB on CPU / 120 MB on GPU. Keeps up on almost any computer.",
    base: "About 80 MB on CPU / 210 MB on GPU. Keeps up live on most laptops.",
    small: "About 250 MB on CPU / 600 MB on GPU. Best accuracy; on CPU it may fall behind during a live lecture (it catches up afterwards).",
  };
  const where = device === "webgpu" ? "Using your graphics card (fast)." : "Your browser doesn't offer GPU access here, so this runs on the CPU.";
  els.modelNote.textContent = `${notes[modelChoice()]} ${where}`;
}

// ------------------------------------------------------------------ audio buffer + Whisper passes

function resetBuffer(startSample) {
  bufPieces = [];
  bufLen = 0;
  bufStart = startSample;
}

function feed(samples) {
  bufPieces.push(samples);
  bufLen += samples.length;
  pump();
}

function peek(n) {
  const out = new Float32Array(n);
  let pos = 0;
  for (const p of bufPieces) {
    if (pos >= n) break;
    const k = Math.min(p.length, n - pos);
    out.set(p.subarray(0, k), pos);
    pos += k;
  }
  return out;
}

function advance(n) {
  n = Math.max(0, Math.min(n, bufLen));
  bufStart += n;
  bufLen -= n;
  while (n > 0 && bufPieces.length) {
    const p = bufPieces[0];
    if (p.length <= n) { n -= p.length; bufPieces.shift(); } else { bufPieces[0] = p.subarray(n); n = 0; }
  }
}

function pump() {
  while (modelReady && !inFlight) {
    const ready = bufLen >= WINDOW || (inputEnded && bufLen > 0);
    if (!ready) break;
    const n = Math.min(bufLen, WINDOW);
    const audio = peek(n);
    const final = inputEnded && bufLen <= WINDOW;
    if (n < SR / 2 || rms(audio) < SILENCE_RMS) { advance(n); continue; }
    inFlight = { id: nextId++, offset: bufStart / SR, duration: n / SR, samples: n, final };
    worker.postMessage({ type: "transcribe", id: inFlight.id, audio }, [audio.buffer]);
  }
  renderStatus();
  if (!isWorking()) onAllDone();
}

const BRACKETED = /^[\[(][^\])]*[\])]$/;    // [BLANK_AUDIO], (music), [inaudible] ...

function cleanChunks(chunks, duration) {
  const out = [];
  for (const c of chunks) {
    const text = (c.text || "").trim();
    if (!text || BRACKETED.test(text)) continue;
    const [s, e] = c.timestamp || [0, null];
    const start = Math.min(Math.max(0, s ?? 0), duration);
    const end = e == null ? null : Math.min(Math.max(start, e), duration);
    out.push({ start, end, text });
  }
  return out;
}

function commit(segs, offset, duration) {
  for (const s of segs) {
    const last = segments[segments.length - 1];
    const prev = segments[segments.length - 2];
    if (last && prev && last.text === s.text && prev.text === s.text) continue;   // repetition loop
    segments.push({ start: offset + s.start, end: offset + (s.end ?? duration), text: s.text });
  }
}

function onResult(msg) {
  const w = inFlight;
  inFlight = null;
  if (!w || msg.id !== w.id) { pump(); return; }
  const segs = cleanChunks(msg.chunks, w.duration);
  let consumed = w.samples;
  if (!w.final && segs.length) {
    const last = segs[segs.length - 1];
    if (segs.length >= 2 && last.start * SR >= MIN_ADVANCE) {
      // Keep finished sentences; re-hear the last one in the next pass.
      commit(segs.slice(0, -1), w.offset, w.duration);
      consumed = Math.round(last.start * SR);
    } else {
      commit(segs, w.offset, w.duration);
      const end = last.end ?? w.duration;
      consumed = Math.round(Math.max(MIN_ADVANCE / SR, Math.min(end, w.duration)) * SR);
    }
  } else {
    commit(segs, w.offset, w.duration);
  }
  advance(consumed);
  save();
  renderPreview();
  pump();
}

function onAllDone() {
  job = null;
  setBusyUi(false);
  renderStatus();
  renderPreview();
}

// ------------------------------------------------------------------ live tab capture

function canCaptureTabs() {
  const md = navigator.mediaDevices;
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const chromium = brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/.test(b.brand));
  const mobile = navigator.userAgentData ? navigator.userAgentData.mobile : /Mobi|Android/i.test(navigator.userAgent);
  return !!(md && md.getDisplayMedia) && chromium && !mobile;
}

async function startCapture() {
  clearError();
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser" },
      audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        suppressLocalAudioPlayback: false,
      },
      preferCurrentTab: false,
      selfBrowserSurface: "exclude",
      systemAudio: "include",
      surfaceSwitching: "include",
    });
  } catch (err) {
    if (err && err.name !== "NotAllowedError") showError(`Could not start sharing: ${err.message}`);
    return;
  }
  const audioTracks = stream.getAudioTracks();
  if (!audioTracks.length) {
    stream.getTracks().forEach((t) => t.stop());
    showError("No audio was shared. Click Start again, pick the Box tab, and make sure \"Also share tab audio\" is switched on.");
    return;
  }

  const ctx = new AudioContext({ sampleRate: SR });
  await ctx.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
  const source = ctx.createMediaStreamSource(new MediaStream(audioTracks));
  const node = new AudioWorkletNode(ctx, "capture");
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination);

  if (!segments.length) {
    audioPieces = [];
    audioSamples = 0;
    resetBuffer(0);
  } else {
    resetBuffer(bufStart);   // resume: keep timestamps running on from the earlier part
  }
  inputEnded = false;
  capture = { stream, ctx, node };
  node.port.onmessage = (e) => {
    if (e.data === "flushed") { finishCapture(); return; }
    const block = e.data;
    audioPieces.push(toInt16(block));
    audioSamples += block.length;
    feed(block);
    const sec = Math.floor(audioSamples / SR);
    if (sec !== lastStatusSecond) { lastStatusSecond = sec; renderStatus(); }
  };
  for (const track of stream.getTracks()) track.addEventListener("ended", stopCapture);
  setBusyUi(true);
  renderStatus();
  renderPreview();
}

function stopCapture() {
  if (!capture || stopping) return;
  stopping = true;
  capture.node.port.postMessage("flush");
  renderStatus();
}

function finishCapture() {
  const { stream, ctx } = capture;
  stream.getTracks().forEach((t) => t.stop());
  ctx.close();
  capture = null;
  stopping = false;
  inputEnded = true;
  save();
  setBusyUi(isWorking());
  pump();
}

// ------------------------------------------------------------------ files + re-transcribe

async function decodeToMono16k(file) {
  const bytes = await file.arrayBuffer();
  const tmp = new AudioContext();
  let decoded;
  try {
    decoded = await tmp.decodeAudioData(bytes);
  } finally {
    tmp.close();
  }
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * SR), SR);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  return (await offline.startRendering()).getChannelData(0);
}

function runBatch(samples) {
  segments = [];
  resetBuffer(0);
  job = { start: 0, total: samples.length };
  inputEnded = false;
  bufPieces = [samples];
  bufLen = samples.length;
  inputEnded = true;
  setBusyUi(true);
  save();
  renderPreview();
  pump();
}

async function transcribeFile(file) {
  if (!file || isWorking()) return;
  clearError();
  if (!els.title.value.trim()) els.title.value = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
  els.recordStatus.textContent = `Reading ${file.name}…`;
  let samples;
  try {
    samples = await decodeToMono16k(file);
  } catch (err) {
    els.recordStatus.textContent = "Not recording";
    showError(`Couldn't read that file (${err.message || err}). Try an .mp3, .m4a, .wav, or .mp4.`);
    return;
  }
  audioPieces = [toInt16(samples)];
  audioSamples = samples.length;
  runBatch(samples);
}

function retranscribe() {
  if (!audioSamples || isWorking()) return;
  loadModel();
  runBatch(storedAudioAsFloat());
}

// ------------------------------------------------------------------ rendering

function setBusyUi(busy) {
  els.model.disabled = busy;
  els.fileBtn.disabled = busy;
  els.redoBtn.disabled = busy || !audioSamples;
  els.audioBtn.disabled = !audioSamples;
  els.newBtn.disabled = busy;
  if (capture) {
    els.recordBtn.textContent = "Stop";
    els.recordBtn.classList.add("btn-recording");
    els.recordBtn.disabled = false;
  } else {
    els.recordBtn.textContent = segments.length ? "Resume transcribing" : "Start transcribing";
    els.recordBtn.classList.remove("btn-recording");
    els.recordBtn.disabled = busy || !canCaptureTabs();
  }
}

function renderStatus() {
  const behind = bufLen / SR;
  const where = device === "webgpu" ? "GPU" : "CPU";
  if (capture) {
    setPill(`● Recording ${clock(audioSamples / SR)}`, "pill-rec");
    let text = stopping ? "Stopping…" : `Recording · ${clock(audioSamples / SR)} captured`;
    if (!modelReady) text += " · waiting for the speech model to finish downloading";
    else if (behind > 75) text += ` · ${clock(behind)} behind (it will catch up after the lecture; keep this tab open)`;
    els.recordStatus.textContent = text;
  } else if (isWorking()) {
    els.recordStatus.textContent = modelReady
      ? `Transcribing… ${clock(behind)} of audio left. Keep this tab open.`
      : "Waiting for the speech model to finish downloading…";
    if (modelReady) setPill(`Transcribing · ${where}`, "pill-ready");
  } else {
    els.recordStatus.textContent = segments.length ? "Done. Copy or download below." : "Not recording";
    if (modelReady) setPill(`Ready · ${where}`, "pill-ready");
  }

  if (job) {
    const pct = Math.min(100, Math.round(((bufStart - job.start) / job.total) * 100));
    els.progress.classList.remove("hidden");
    els.progressFill.style.width = `${pct}%`;
    els.progressText.textContent = `${pct}%`;
  } else {
    els.progress.classList.add("hidden");
  }
}

function renderPreview() {
  const box = els.preview;
  const nearBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  const info = lectureInfo();
  if (!segments.length && !isWorking()) {
    box.innerHTML = '<p class="muted empty">Your transcript will appear here.</p>';
    els.stats.textContent = "";
    return;
  }
  let html = `<h3>${escapeHtml(info.title)}</h3><p class="meta">${escapeHtml(info.meta)}</p>`;
  html += renderHtmlBody(info, els.timestamps.checked);
  if (isWorking()) html += `<p class="pending">${capture ? "Listening… new text appears about every 30 seconds." : "Transcribing…"}</p>`;
  box.innerHTML = html;
  if (nearBottom) box.scrollTop = box.scrollHeight;
  const words = segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
  els.stats.textContent = words ? `${words.toLocaleString()} words` : "";
}

// ------------------------------------------------------------------ share

function requireText() {
  if (!segments.length) { showError("There's no transcript yet."); return false; }
  clearError();
  return true;
}

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { btn.textContent = old; }, 1600);
}

async function copyText(formatted) {
  if (!requireText()) return;
  const info = lectureInfo();
  const ts = els.timestamps.checked;
  const plain = renderPlain(info, ts);
  try {
    if (formatted && window.ClipboardItem) {
      const html = `<h1>${escapeHtml(info.title)}</h1><p><em>${escapeHtml(info.meta)}</em></p>${renderHtmlBody(info, ts)}`;
      await navigator.clipboard.write([new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      })]);
    } else {
      await navigator.clipboard.writeText(plain);
    }
    flash(formatted ? els.copyHtmlBtn : els.copyBtn, "Copied!");
  } catch {
    showError("Your browser blocked clipboard access. Use Download instead.");
  }
}

function saveBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function baseName() {
  return [els.course.value.trim(), els.title.value.trim() || "lecture"].filter(Boolean).map(slugify).join("_");
}

function download() {
  if (!requireText()) return;
  const fmt = els.format.value;
  const text = render(lectureInfo(), fmt, els.timestamps.checked);
  saveBlob(new Blob([text], { type: `${FORMATS[fmt].mime};charset=utf-8` }), `${baseName()}_transcript${FORMATS[fmt].ext}`);
}

function downloadWav() {
  if (!audioSamples) return;
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const dataBytes = audioSamples * 2;
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, dataBytes, true);
  saveBlob(new Blob([header, ...audioPieces], { type: "audio/wav" }), `${baseName()}_audio.wav`);
}

function newTranscript() {
  if (isWorking()) return;
  if (segments.length && !confirm("Start a new transcript? Make sure you've downloaded or copied this one first.")) return;
  segments = [];
  audioPieces = [];
  audioSamples = 0;
  resetBuffer(0);
  els.title.value = "";
  els.course.value = "";
  localStorage.removeItem(STORE_KEY);
  clearError();
  els.restoreBanner.classList.add("hidden");
  setBusyUi(false);
  renderStatus();
  renderPreview();
}

// ------------------------------------------------------------------ persistence

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      title: els.title.value, course: els.course.value, segments, offset: bufStart + bufLen, savedAt: Date.now(),
    }));
  } catch { /* storage full or disabled: the in-page copy still works */ }
}

function restore() {
  try {
    const data = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (!data || !data.segments || !data.segments.length) return;
    segments = data.segments;
    resetBuffer(Math.round(data.offset || 0));
    els.title.value = data.title || "";
    els.course.value = data.course || "";
    els.restoreBanner.classList.remove("hidden");
  } catch { /* ignore corrupt storage */ }
}

// ------------------------------------------------------------------ wiring

function wireDrop(zone, onFile) {
  let depth = 0;
  zone.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; zone.classList.add("drag-over"); });
  zone.addEventListener("dragover", (e) => e.preventDefault());
  zone.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) zone.classList.remove("drag-over"); });
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    zone.classList.remove("drag-over");
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) onFile(file);
  });
}

async function init() {
  for (const [value, { label }] of Object.entries(FORMATS)) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    els.format.appendChild(opt);
  }
  if (!canCaptureTabs()) els.browserWarning.classList.remove("hidden");

  restore();
  setBusyUi(false);
  renderStatus();
  renderPreview();

  els.recordBtn.addEventListener("click", () => (capture ? stopCapture() : startCapture()));
  els.fileBtn.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", () => { transcribeFile(els.fileInput.files[0]); els.fileInput.value = ""; });
  wireDrop(els.dropZone, transcribeFile);
  els.copyBtn.addEventListener("click", () => copyText(false));
  els.copyHtmlBtn.addEventListener("click", () => copyText(true));
  els.downloadBtn.addEventListener("click", download);
  els.audioBtn.addEventListener("click", downloadWav);
  els.redoBtn.addEventListener("click", retranscribe);
  els.newBtn.addEventListener("click", newTranscript);
  els.timestamps.addEventListener("change", renderPreview);
  els.title.addEventListener("input", () => { renderPreview(); save(); });
  els.course.addEventListener("input", () => { renderPreview(); save(); });
  els.restoreDismiss.addEventListener("click", () => els.restoreBanner.classList.add("hidden"));
  els.model.addEventListener("change", () => { updateModelNote(); loadModel(); });
  window.addEventListener("beforeunload", (e) => { if (isWorking()) { e.preventDefault(); e.returnValue = ""; } });

  device = await pickDevice();
  updateModelNote();
  loadModel();
}

init();
