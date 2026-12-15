import { createRenderer } from "./engine/engine.js";

function getParams() {
  return new URLSearchParams(location.search);
}

function setInfo(info, { title, author, description }) {
  info.innerHTML = "";

  const heading = document.createElement("div");
  heading.className = "info-heading";
  heading.textContent = author ? `${title} — ${author}` : title;
  info.appendChild(heading);

  if (description) {
    const desc = document.createElement("div");
    desc.className = "info-description";
    desc.textContent = description;
    info.appendChild(desc);
  }
}

// Touch-primary devices (phones/tablets) get the pre-rendered movie instead
// of a live WebGL render: real-time shader rendering is heavy on phone GPUs
// and drains battery, while playing an mp4 is cheap hardware video decoding.
function isMobileLike() {
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

const AUDIO_ERROR_NAMES = {
  1: "ABORTED",
  2: "NETWORK",
  3: "DECODE",
  4: "SRC_NOT_SUPPORTED",
};

// shaders/<id>/sounds.mp3 is optional background audio for the piece and
// loops for as long as the viewer stays on the page. Browsers block
// autoplay with sound until a user gesture, so if the initial play() is
// rejected we retry on the first click/tap/keypress. Every failure reason
// is both logged and shown on screen (as the .sound-hint text) so it can be
// diagnosed on a phone with no devtools attached.
async function setupAudio(id) {
  const src = `shaders/${encodeURIComponent(id)}/sounds.mp3`;

  let hint = null;
  const showStatus = (text) => {
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "sound-hint";
      document.body.appendChild(hint);
    }
    hint.textContent = text;
  };
  const hideStatus = () => {
    if (hint) {
      hint.remove();
      hint = null;
    }
  };

  let res;
  try {
    res = await fetch(src, { method: "HEAD", cache: "no-store" });
  } catch (err) {
    // Unlike a 404 (which just means "no sounds.mp3 for this shader" and is
    // expected), a thrown fetch means the request never got a response at
    // all — CORS, mixed content (https page / http asset), DNS, a refused
    // connection, etc. That's always a real problem worth surfacing.
    console.warn(`sounds.mp3: HEAD request failed (${err.message})`);
    showStatus(`🔈 音声取得エラー: ${err.message}`);
    return;
  }
  if (!res.ok) {
    // 404 just means this shader has no sounds.mp3 — not worth surfacing.
    if (res.status !== 404) {
      console.warn(`sounds.mp3: HEAD request returned ${res.status}`);
      showStatus(`🔈 音声の読み込みエラー (HTTP ${res.status})`);
    }
    return;
  }

  const audio = new Audio(src);
  audio.loop = true;
  audio.addEventListener("error", () => {
    const name = AUDIO_ERROR_NAMES[audio.error?.code] || `code ${audio.error?.code}`;
    console.warn(`sounds.mp3: playback error (${name})`);
    showStatus(`🔈 音声エラー: ${name}`);
  });

  const tryPlay = () =>
    audio.play().then(hideStatus, (err) => {
      console.warn(`sounds.mp3: play() rejected (${err.name}: ${err.message})`);
      showStatus(`🔈 タップして音を再生 (${err.name})`);
      throw err;
    });

  tryPlay().catch(() => {
    // Mobile Safari in particular doesn't always treat "pointerdown" as a
    // qualifying gesture for unlocking audio, so listen for every common
    // gesture type (touch, mouse, keyboard) and let whichever fires first win.
    const gestureEvents = ["pointerdown", "touchend", "click", "keydown"];
    const resume = () => {
      gestureEvents.forEach((type) => document.removeEventListener(type, resume));
      tryPlay().catch(() => {});
    };
    gestureEvents.forEach((type) => document.addEventListener(type, resume, { passive: true }));
  });
}

// Resolves with a ready-to-play <video> for docs/movie/<id>.mp4, or null if
// no movie exists yet for this shader, so the caller can fall back to the
// live WebGL renderer.
function loadMobileVideo(id) {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.id = "canvas";
    video.autoplay = true;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.addEventListener("loadeddata", () => resolve(video), { once: true });
    video.addEventListener("error", () => resolve(null), { once: true });
    video.src = `movie/${encodeURIComponent(id)}.mp4`;
  });
}

async function main() {
  const params = getParams();
  const id = params.get("id");
  // ?capture=1 is used by scripts/build-movies.mjs to drive the renderer
  // frame-by-frame (via window.__renderer.renderOnce) instead of free-running
  // rAF playback, and to hide the back link / caption from the recording.
  const capture = params.has("capture");
  // ?noaudio=1 is used by scripts/build-thumbs.mjs (and implied by capture):
  // a headless screenshot/recording run never has a user gesture to unlock
  // playback, so sounds.mp3 would just sit there failing to play anyway —
  // and for a large file, the attempted download alone can keep the page's
  // network busy long enough to blow past build-thumbs.mjs's navigation
  // timeout. Skip it outright instead.
  const noAudio = capture || params.has("noaudio");
  const info = document.getElementById("info");
  let canvas = document.getElementById("canvas");

  if (capture) document.body.classList.add("capture-mode");

  if (!id) {
    info.textContent = "シェーダーIDが指定されていません。";
    return;
  }

  const shaderJsonRes = await fetch(`shaders/${id}/shader.json`, { cache: "no-store" });
  if (!shaderJsonRes.ok) {
    info.textContent = `shader.json が見つかりません: ${id}`;
    return;
  }
  const meta = await shaderJsonRes.json();

  setInfo(info, { title: meta.title || id, author: meta.author, description: meta.description });

  if (!noAudio) setupAudio(id);

  if (!capture && isMobileLike()) {
    const video = await loadMobileVideo(id);
    if (video) {
      canvas.replaceWith(video);
      video.play().catch(() => {});
      return;
    }
    // no movie generated for this shader yet — fall back to the live renderer below.
  }

  const imagePath = meta.buffers?.image || "image.glsl";
  const glslRes = await fetch(`shaders/${id}/${imagePath}`, { cache: "no-store" });
  if (!glslRes.ok) {
    info.textContent = `シェーダーソースが見つかりません: ${imagePath}`;
    return;
  }
  const source = await glslRes.text();

  const renderer = createRenderer(canvas, source, { pixelRatio: capture ? 1 : window.devicePixelRatio || 1 });
  window.__renderer = renderer;

  if (!capture) renderer.start();
}

main();
