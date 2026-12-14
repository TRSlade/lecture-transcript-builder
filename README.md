# Lecture Transcript Builder

Transcribe a lecture video (e.g. Box) while it plays in another browser tab.
Free, nothing to install, and everything runs in your browser: no audio or
text is uploaded anywhere.

**How to use:** open the site in Chrome or Edge, click **Start transcribing**,
choose the lecture tab with **Also share tab audio** turned on, and play the
video. Text appears about every 30 seconds. When it ends, click **Stop**,
then copy the transcript or download it as a web page (Print → Save as PDF),
text, Markdown, or subtitles. You can also transcribe an audio/video file.

Speech recognition is OpenAI's Whisper running locally via
[Transformers.js](https://github.com/huggingface/transformers.js) (GPU via
WebGPU when available, otherwise CPU). The model downloads once and is then
cached by your browser. Always spot-check names, numbers, and technical terms.

Run locally: `python -m http.server 8000` in this folder, then open
http://localhost:8000.
