// Turn Whisper segments ({start, end, text}) into readable, shareable formats.
// Port of lecture_tools/transcript_export.py.

const SENTENCE_GAP_S = 1.2;   // new paragraph after this much silence if the last line ended a sentence
const HARD_GAP_S = 2.4;       // a longer gap always starts a new paragraph
const MAX_PARAGRAPH_CHARS = 720;
const ENDS_SENTENCE = /[.?!…]["')\]]?\s*$/;

export const FORMATS = {
  html: { label: "Web page (.html) — best for sharing / Save as PDF", ext: ".html", mime: "text/html" },
  txt: { label: "Readable text (.txt)", ext: ".txt", mime: "text/plain" },
  markdown: { label: "Markdown (.md)", ext: ".md", mime: "text/markdown" },
  timestamped: { label: "Line-by-line timestamps (.txt)", ext: "_timestamped.txt", mime: "text/plain" },
  srt: { label: "Subtitles (.srt)", ext: ".srt", mime: "application/x-subrip" },
};

export function hms(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

function srtTime(seconds) {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor((ms % 3600000) / 60000))}:`
    + `${pad(Math.floor((ms % 60000) / 1000))},${pad(ms % 1000, 3)}`;
}

export function prettyDuration(seconds) {
  if (!seconds) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return s < 600 ? `${m} min ${String(sec).padStart(2, "0")}s` : `${m} min`;
  return `${sec}s`;
}

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function paragraphs(segments) {
  const out = [];
  let current = [];
  const flush = () => {
    const text = current.map((s) => s.text.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    if (text) out.push({ start: current[0].start, end: current[current.length - 1].end, text });
    current = [];
  };
  for (const seg of segments) {
    if (!seg.text || !seg.text.trim()) continue;
    if (!current.length) { current.push(seg); continue; }
    const prev = current[current.length - 1];
    const gap = seg.start - prev.end;
    const length = current.reduce((n, s) => n + s.text.trim().length, 0);
    const ended = ENDS_SENTENCE.test(prev.text);
    if (gap >= HARD_GAP_S || (gap >= SENTENCE_GAP_S && ended) || (length >= MAX_PARAGRAPH_CHARS && ended)) flush();
    current.push(seg);
  }
  flush();
  return out;
}

// info: { title, meta, segments }
export function renderPlain(info, timestamps = false) {
  const lines = [info.title, info.meta, ""];
  for (const p of paragraphs(info.segments)) {
    lines.push(timestamps ? `[${hms(p.start)}] ${p.text}` : p.text, "");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function renderMarkdown(info, timestamps = false) {
  const parts = [`# ${info.title}`, "", `*${info.meta}*`, ""];
  for (const p of paragraphs(info.segments)) {
    parts.push(timestamps ? `**[${hms(p.start)}]** ${p.text}` : p.text, "");
  }
  parts.push("---", "*Transcribed in the browser with Whisper. Please spot-check names, numbers, and technical terms.*", "");
  return parts.join("\n");
}

export function renderHtmlBody(info, timestamps = true) {
  return paragraphs(info.segments).map((p) => timestamps
    ? `<p><span class="ts">${hms(p.start)}</span>${escapeHtml(p.text)}</p>`
    : `<p>${escapeHtml(p.text)}</p>`).join("\n");
}

export function renderHtmlDocument(info, timestamps = true) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(info.title)}</title>
<style>
  body { margin: 0; background: #fbfbfd; color: #1a1a1a; font-family: "Segoe UI", Calibri, Georgia, serif; line-height: 1.55; }
  article { max-width: 42rem; margin: 0 auto; padding: 2.25rem 1.5rem 3.5rem; }
  header { border-bottom: 1px solid #d8dbe3; padding-bottom: 1rem; margin-bottom: 1.6rem; }
  h1 { font-size: 1.7rem; font-weight: 650; line-height: 1.25; margin: 0 0 .45rem; }
  .meta { color: #5c6370; font-size: .92rem; margin: 0; }
  p { margin: 0 0 1rem; font-size: 1.05rem; }
  .ts { display: inline-block; min-width: 4.6em; margin-right: .45em; color: #5c6370;
        font-family: "Cascadia Mono", Consolas, monospace; font-size: .82em; user-select: none; }
  footer { margin-top: 2rem; padding-top: .85rem; border-top: 1px solid #d8dbe3; color: #5c6370; font-size: .8rem; }
  @media print { body { background: white; } article { max-width: none; padding: 0; } }
</style>
</head>
<body>
<article>
<header>
  <h1>${escapeHtml(info.title)}</h1>
  <p class="meta">${escapeHtml(info.meta)}</p>
</header>
${renderHtmlBody(info, timestamps)}
<footer>Transcribed in the browser with Whisper. Please spot-check names, numbers, and technical terms.</footer>
</article>
</body>
</html>
`;
}

export function renderTimestamped(info) {
  return info.segments.filter((s) => s.text).map((s) => `[${hms(s.start)}] ${s.text}`).join("\n") + "\n";
}

export function renderSrt(info) {
  return info.segments.filter((s) => s.text)
    .map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join("\n") + "\n";
}

export function render(info, fmt, timestamps) {
  switch (fmt) {
    case "html": return renderHtmlDocument(info, timestamps);
    case "txt": return renderPlain(info, timestamps);
    case "markdown": return renderMarkdown(info, timestamps);
    case "timestamped": return renderTimestamped(info);
    case "srt": return renderSrt(info);
    default: throw new Error(`Unknown format ${fmt}`);
  }
}

export function slugify(name) {
  return (name || "").trim().replace(/[^\w\-]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "lecture";
}
