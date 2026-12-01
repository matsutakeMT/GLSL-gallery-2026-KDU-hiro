// docs/shaders/list.json の各シェーダーを 1920x1080 の MP4 に変換し
// docs/movie/<id>.mp4 として書き出す。要 ffmpeg (PATH に通っていること)。
//
// 各フレームは requestAnimationFrame 任せの実時間録画ではなく、
// view.html?capture=1 が公開する window.__renderer.renderOnce(t) を
// 固定タイムステップで直接呼び出して撮影するので、マシンの速度に関わらず
// 常に同じ滑らかさの動画になる(1フレームの描画がどれだけ遅くても結果は同じ)。
//
// 長さは既定では固定秒数ではなく、各シェーダーの image.glsl が iTime を
// どう使っているかから推定する(lib/estimate-loop-duration.mjs)。さらに、
// 動画をそのままループ再生したときの継ぎ目を目立たなくするため、実際には
// (長さ + オーバーラップ) 秒ぶん多く撮影し、末尾のオーバーラップ区間を
// 先頭へクロスフェードしてから繋ぎ直している。
import { readFile, mkdir, unlink } from "node:fs/promises";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { estimateLoopDurationSeconds } from "./lib/estimate-loop-duration.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.join(__dirname, "..", "docs");
const shadersDir = path.join(docsDir, "shaders");
const listPath = path.join(shadersDir, "list.json");
const movieDir = path.join(docsDir, "movie");

const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = Number(process.env.MOVIE_FPS) || 30;
// 指定されていれば全シェーダーに固定秒数を使う(未指定なら iTime から自動推定)。
const FORCED_DURATION_SEC = process.env.MOVIE_DURATION ? Number(process.env.MOVIE_DURATION) : null;
// ループの継ぎ目を隠すクロスフェードの長さ(秒)。0 にすると無効化できる。
const LOOP_OVERLAP_SEC = process.env.MOVIE_LOOP_OVERLAP !== undefined ? Number(process.env.MOVIE_LOOP_OVERLAP) : 1;
const PER_SHADER_TIMEOUT_MS = 20 * 60 * 1000; // full-HD software rendering can be slow

const MIME_TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".css": "text/css",
  ".glsl": "text/plain",
  ".png": "image/png",
};

// view.html loads its JS as an ES module, which browsers refuse to fetch
// over file://. Serve docs/ over plain HTTP so puppeteer can actually run it.
function startServer(rootDir) {
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(req.url.split("?")[0]);
      const filePath = path.join(rootDir, urlPath === "/" ? "index.html" : urlPath);
      const data = await readFile(filePath);
      res.writeHead(200, { "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function checkFfmpeg() {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-version"]);
    proc.on("error", () =>
      reject(
        new Error(
          "ffmpeg が見つかりません。インストールして PATH に通してから再実行してください " +
            "(例: winget install Gyan.FFmpeg / choco install ffmpeg / apt-get install ffmpeg / brew install ffmpeg)。"
        )
      )
    );
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg -version exited with code ${code}`))));
  });
}

async function resolveDurationSeconds(shader) {
  if (FORCED_DURATION_SEC) return FORCED_DURATION_SEC;
  if (shader.loopSeconds) return Number(shader.loopSeconds);

  try {
    const metaRaw = await readFile(path.join(shadersDir, shader.id, "shader.json"), "utf-8");
    const meta = JSON.parse(metaRaw);
    if (meta.loopSeconds) return Number(meta.loopSeconds);
    const imagePath = meta.buffers?.image || "image.glsl";
    const glsl = await readFile(path.join(shadersDir, shader.id, imagePath), "utf-8");
    return estimateLoopDurationSeconds(glsl);
  } catch {
    return estimateLoopDurationSeconds(""); // falls back to the default
  }
}

// Renders `seconds` worth of frames at fixed timesteps and encodes them
// straight to an mp4 via ffmpeg (stdin fed with jpeg frames).
async function renderRaw(page, seconds, outPath) {
  const totalFrames = Math.round(seconds * FPS);
  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-y",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "-r", String(FPS),
      "-i", "-",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-r", String(FPS),
      outPath,
    ],
    { stdio: ["pipe", "ignore", "pipe"] }
  );

  let ffmpegErr = "";
  ffmpeg.stderr.on("data", (d) => (ffmpegErr += d.toString()));
  const ffmpegDone = new Promise((resolve, reject) => {
    ffmpeg.on("error", reject);
    ffmpeg.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${ffmpegErr.slice(-2000)}`))));
  });

  for (let i = 0; i < totalFrames; i++) {
    const t = i / FPS;
    await page.evaluate((time) => window.__renderer.renderOnce(time), t);
    const frame = await page.screenshot({ type: "jpeg", quality: 90 });
    if (!ffmpeg.stdin.write(frame)) {
      await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
    }
  }
  ffmpeg.stdin.end();
  await ffmpegDone;
  return totalFrames;
}

// Crossfades the trailing `overlapSec` of rawPath into its own beginning, so
// the clip can be played on an infinite <video loop> with no visible seam:
// out = concat( xfade(rawTail, rawHead, overlapSec), rawBody )
// where rawBody = raw[overlap, duration) continues seamlessly out of the
// blended head (it's literally the next instant of the same footage), and
// the wrap-around (end of out -> start of out) is softened by the fade
// instead of cutting hard.
function applyLoopCrossfade(rawPath, outPath, durationSec, overlapSec) {
  const body = durationSec - overlapSec;
  const filter =
    `[0:v]trim=start=${overlapSec}:end=${durationSec},setpts=PTS-STARTPTS[body];` +
    `[1:v]trim=start=0:end=${overlapSec},setpts=PTS-STARTPTS[head];` +
    `[0:v]trim=start=${durationSec}:end=${durationSec + overlapSec},setpts=PTS-STARTPTS[tail];` +
    `[tail][head]xfade=transition=fade:duration=${overlapSec}:offset=0[blendstart];` +
    `[blendstart][body]concat=n=2:v=1:a=0[outv]`;

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-y",
        "-i", rawPath,
        "-i", rawPath,
        "-filter_complex", filter,
        "-map", "[outv]",
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        outPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
    let err = "";
    ffmpeg.stderr.on("data", (d) => (err += d.toString()));
    ffmpeg.on("error", reject);
    ffmpeg.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg (loop crossfade, body=${body}s) exited with ${code}: ${err.slice(-2000)}`))
    );
  });
}

async function encodeMovie(page, port, shader) {
  const url = `http://127.0.0.1:${port}/view.html?id=${encodeURIComponent(shader.id)}&capture=1`;
  await page.goto(url, { waitUntil: "networkidle0" });
  await page.waitForFunction("window.__renderer !== undefined", { timeout: 15000 });

  const durationSec = await resolveDurationSeconds(shader);
  const overlapSec = Math.min(LOOP_OVERLAP_SEC, Math.max(0, durationSec - 1));
  const outPath = path.join(movieDir, `${shader.id}.mp4`);

  if (overlapSec <= 0) {
    const frames = await renderRaw(page, durationSec, outPath);
    console.log(`movie: ${shader.id} -> ${path.relative(process.cwd(), outPath)} (${frames} frames @ ${FPS}fps, ${durationSec}s, no loop crossfade)`);
    return;
  }

  const rawPath = path.join(movieDir, `.raw-${shader.id}.mp4`);
  try {
    const frames = await renderRaw(page, durationSec + overlapSec, rawPath);
    await applyLoopCrossfade(rawPath, outPath, durationSec, overlapSec);
    console.log(
      `movie: ${shader.id} -> ${path.relative(process.cwd(), outPath)} (${frames} frames captured @ ${FPS}fps, ${durationSec}s loop, ${overlapSec}s crossfade)`
    );
  } finally {
    await unlink(rawPath).catch(() => {});
  }
}

async function main() {
  await checkFfmpeg();

  const list = JSON.parse(await readFile(listPath, "utf-8"));
  if (!list.length) {
    console.log("no shaders to render");
    return;
  }

  await mkdir(movieDir, { recursive: true });

  const server = await startServer(docsDir);
  const { port } = server.address();

  // Headless Chromium has no GPU, so WebGL needs to be forced onto SwiftShader's
  // software rasterizer; --no-sandbox / --disable-dev-shm-usage are needed for
  // Chrome to launch at all inside GitHub Actions' containerized runners.
  const browser = await puppeteer.launch({
    args: [
      "--enable-unsafe-swiftshader",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ],
  });

  const failed = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });

    for (const shader of list) {
      try {
        await withTimeout(encodeMovie(page, port, shader), PER_SHADER_TIMEOUT_MS, shader.id);
      } catch (err) {
        // One broken/slow shader must not block the rest from getting a movie.
        console.warn(`skip movie for "${shader.id}": ${err.message}`);
        failed.push(shader.id);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  if (failed.length) {
    console.warn(`${failed.length}/${list.length} movie(s) failed: ${failed.join(", ")}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
