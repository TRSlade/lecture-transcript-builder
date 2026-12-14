// Runs Whisper in a background thread so the page stays responsive.
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;

const MODELS = {
  tiny: "onnx-community/whisper-tiny.en",
  base: "onnx-community/whisper-base.en",
  small: "onnx-community/whisper-small.en",
};

let asr = null;
let loadedKey = null;

async function load(model, device) {
  const key = `${model}|${device}`;
  if (asr && loadedKey === key) return;
  if (asr && asr.dispose) await asr.dispose();
  asr = null;
  loadedKey = null;
  const dtype = device === "webgpu"
    ? { encoder_model: "fp32", decoder_model_merged: "q4" }
    : { encoder_model: "q8", decoder_model_merged: "q8" };
  asr = await pipeline("automatic-speech-recognition", MODELS[model], {
    device,
    dtype,
    progress_callback: (p) => self.postMessage({ type: "progress", data: p }),
  });
  // Warm up (compiles GPU shaders now rather than on the first real chunk).
  await asr(new Float32Array(16000), { return_timestamps: true });
  loadedKey = key;
}

self.onmessage = async (event) => {
  const msg = event.data;
  try {
    if (msg.type === "load") {
      await load(msg.model, msg.device);
      self.postMessage({ type: "ready", model: msg.model, device: msg.device });
    } else if (msg.type === "transcribe") {
      const t0 = performance.now();
      const out = await asr(msg.audio, { return_timestamps: true });
      self.postMessage({
        type: "result",
        id: msg.id,
        text: out.text,
        chunks: out.chunks || [],
        ms: performance.now() - t0,
      });
    }
  } catch (err) {
    self.postMessage({ type: "error", stage: msg.type, id: msg.id, message: String(err && err.message || err) });
  }
};
