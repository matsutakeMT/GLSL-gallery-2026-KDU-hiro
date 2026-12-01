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

// shaders/<id>/sounds.mp3 is optional background audio for the piece and
// loops for as long as the viewer stays on the page. Browsers block
// autoplay with sound until a user gesture, so if the initial play() is
// rejected we retry on the first click/tap/keypress.
async function setupAudio(id) {
  const src = `shaders/${encodeURIComponent(id)}/sounds.mp3`;
  try {
    const res = await fetch(src, { method: "HEAD", cache: "no-store" });
    if (!res.ok) return;
  } catch {
    return;
  }
  const audio = new Audio(src);
  audio.loop = true;
  audio.play().catch(() => {
    // Autoplay-with-sound is blocked until the page sees a user gesture, so
    // without a visible cue the audio just silently never starts. Show a
    // hint and remove it once playback actually begins.
    const hint = document.createElement("div");
    hint.className = "sound-hint";
    hint.textContent = "🔈 タップして音を再生";
    document.body.appendChild(hint);
    // Mobile Safari in particular doesn't always treat "pointerdown" as a
    // qualifying gesture for unlocking audio, so listen for every common
    // gesture type (touch, mouse, keyboard) and let whichever fires first win.
    const gestureEvents = ["pointerdown", "touchend", "click", "keydown"];
    const resume = () => {
      gestureEvents.forEach((type) => document.removeEventListener(type, resume));
      audio.play().then(() => hint.remove()).catch(() => {});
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

  if (!capture) setupAudio(id);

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
