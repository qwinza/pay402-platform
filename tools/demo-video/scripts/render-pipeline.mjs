#!/usr/bin/env node
/**
 * Full End-to-End Render & QA Pipeline for Pay402 90s Demo Video.
 *
 * Steps:
 *   1. Run Evidence Collector (unless `--skip-collect` is passed)
 *   2. Run Procedural Audio Generator -> public/audio/demo-soundtrack.wav
 *   3. Render raw silent 1080p30 H.264 video via Remotion
 *   4. Mux + re-encode via FFmpeg (libx264, yuv420p, +faststart, aac 128k, < 25 MB)
 *   5. Render 1920x1080 thumbnail PNG via Remotion Still
 *   6. Generate 3x2 contact sheet PNG (5s, 22s, 45s, 64s, 78s, 87s) via FFmpeg
 *   7. Run strict ffprobe QA assertions and print full report
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "out");
const FRAMES_DIR = path.join(OUT_DIR, "_frames");
const FINAL_MP4 = path.join(OUT_DIR, "pay402-demo-90s-1080p.mp4");
const THUMBNAIL_PNG = path.join(OUT_DIR, "pay402-demo-thumbnail.png");
const CONTACT_SHEET_PNG = path.join(OUT_DIR, "pay402-demo-contact-sheet.png");
const AUDIO_WAV = path.join(ROOT, "public", "audio", "demo-soundtrack.wav");

const SKIP_COLLECT = process.argv.includes("--skip-collect");
const MAX_BYTES = 25 * 1024 * 1024;
const TARGET_SAFE_BYTES = 24 * 1024 * 1024;

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

function findChrome() {
  for (const c of CHROME_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, {
    cwd: ROOT,
    stdio: "inherit",
    ...opts,
  });
}

function detectFramePattern() {
  const files = fs
    .readdirSync(FRAMES_DIR)
    .filter((f) => /^element-\d+\.jpeg$/i.test(f))
    .sort();
  if (files.length < 2700) {
    throw new Error(`Expected 2700 rendered JPEG frames in ${FRAMES_DIR}, found ${files.length}`);
  }
  const sample = files[0];
  const digits = sample.match(/^element-(\d+)\.jpeg$/i)?.[1] ?? "0";
  const width = digits.length;
  return path.join(FRAMES_DIR, width > 1 ? `element-%0${width}d.jpeg` : "element-%d.jpeg");
}

function encodeFinalMp4(framePattern, crf) {
  run("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-framerate",
    "30",
    "-start_number",
    "0",
    "-i",
    framePattern,
    "-i",
    AUDIO_WAV,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(crf),
    "-vf",
    "scale=in_range=full:out_range=tv,format=yuv420p",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-r",
    "30",
    "-movflags",
    "+faststart",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    FINAL_MP4,
  ]);
}

function buildContactSheet() {
  const timestamps = [5, 22, 45, 64, 78, 87];
  const frameFiles = [];

  for (const ts of timestamps) {
    const tmp = path.join(OUT_DIR, `_cs_${ts}s.png`);
    frameFiles.push(tmp);
    run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      String(ts),
      "-i",
      FINAL_MP4,
      "-frames:v",
      "1",
      "-vf",
      "scale=640:360",
      tmp,
    ]);
  }

  const inputArgs = frameFiles.flatMap((f) => ["-i", f]);
  run("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputArgs,
    "-filter_complex",
    "[0:v][1:v][2:v][3:v][4:v][5:v]xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0",
    CONTACT_SHEET_PNG,
  ]);

  for (const f of frameFiles) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

function verifyWithFfprobe() {
  const raw = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", FINAL_MP4],
    { encoding: "utf-8" },
  );
  const info = JSON.parse(raw);
  const video = info.streams.find((s) => s.codec_type === "video");
  const audio = info.streams.find((s) => s.codec_type === "audio");
  const duration = Number(info.format.duration);
  const sizeBytes = Number(info.format.size);
  const sizeMb = sizeBytes / (1024 * 1024);

  console.log("\n=== ffprobe QA Report ===");
  console.log(
    JSON.stringify(
      {
        file: path.relative(ROOT, FINAL_MP4),
        sizeBytes,
        sizeMB: Number(sizeMb.toFixed(2)),
        durationSecs: Number(duration.toFixed(3)),
        video: video
          ? {
              codec: video.codec_name,
              width: video.width,
              height: video.height,
              pix_fmt: video.pix_fmt,
              r_frame_rate: video.r_frame_rate,
              avg_frame_rate: video.avg_frame_rate,
              nb_frames: video.nb_frames,
            }
          : null,
        audio: audio
          ? {
              codec: audio.codec_name,
              sample_rate: audio.sample_rate,
              channels: audio.channels,
              bit_rate: audio.bit_rate,
            }
          : null,
      },
      null,
      2,
    ),
  );

  const failures = [];
  if (!video || video.codec_name !== "h264") failures.push("video codec != h264");
  if (!video || video.width !== 1920 || video.height !== 1080) {
    failures.push(`resolution ${video?.width}x${video?.height} != 1920x1080`);
  }
  if (!video || video.pix_fmt !== "yuv420p") failures.push(`pix_fmt ${video?.pix_fmt} != yuv420p`);
  if (!video || video.r_frame_rate !== "30/1") {
    failures.push(`fps ${video?.r_frame_rate} != 30/1`);
  }
  if (!audio || audio.codec_name !== "aac") failures.push("audio codec != aac");
  if (!audio || audio.channels !== 2) failures.push(`audio channels ${audio?.channels} != 2`);
  if (duration < 89.5 || duration > 90.5) {
    failures.push(`duration ${duration.toFixed(2)}s outside 89.5-90.5s`);
  }
  if (sizeBytes >= MAX_BYTES) {
    failures.push(`file size ${sizeMb.toFixed(2)} MB >= 25 MB`);
  }

  if (failures.length > 0) {
    throw new Error(`QA FAILED: ${failures.join("; ")}`);
  }
  console.log("QA PASS: All video, audio, codec, duration, and size gates passed.");
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (!SKIP_COLLECT) {
    run("node", ["scripts/collect-evidence.mjs"]);
  } else {
    console.log("[render] --skip-collect enabled; reusing existing src/data/evidence.json");
  }

  run("node", ["scripts/generate-audio.mjs"]);

  const chromePath = findChrome();
  const browserArgs = chromePath ? [`--browser-executable=${chromePath}`] : [];

  fs.rmSync(FRAMES_DIR, { recursive: true, force: true });

  // Render JPEG sequence so encoding uses system FFmpeg (avoids Remotion bundled
  // compositor EPIPE on macOS < 15).
  run("npx", [
    "remotion",
    "render",
    "src/index.ts",
    "Pay402Demo",
    FRAMES_DIR,
    "--sequence",
    "--image-format=jpeg",
    "--jpeg-quality=92",
    "--concurrency=2",
    "--overwrite",
    ...browserArgs,
  ]);

  const framePattern = detectFramePattern();
  encodeFinalMp4(framePattern, 21);
  let sizeBytes = fs.statSync(FINAL_MP4).size;
  if (sizeBytes > TARGET_SAFE_BYTES) {
    console.log(
      `[render] Size ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB > 24 MB; re-encoding with CRF 24 ...`,
    );
    encodeFinalMp4(framePattern, 24);
    sizeBytes = fs.statSync(FINAL_MP4).size;
  }

  fs.rmSync(FRAMES_DIR, { recursive: true, force: true });

  run("npx", [
    "remotion",
    "still",
    "src/index.ts",
    "Pay402Thumbnail",
    THUMBNAIL_PNG,
    "--overwrite",
    ...browserArgs,
  ]);

  buildContactSheet();
  verifyWithFfprobe();
}

main().catch((err) => {
  console.error("[render] Fatal error:", err);
  process.exit(1);
});

