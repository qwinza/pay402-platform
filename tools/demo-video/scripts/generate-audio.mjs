#!/usr/bin/env node
/**
 * Procedural Audio Generator for Pay402 90s Demo Video.
 *
 * Uses FFmpeg lavfi sine/aevalsrc synthesis (zero external copyrighted assets)
 * to generate a clean 90.0s stereo 48kHz WAV track featuring:
 *   - Very subtle warm low-volume ambient pad (~ -30 dB) with smooth fade-in/out
 *   - Soft UI SFX chimes aligned with exact key frame transitions:
 *       0.4s  intro shimmer
 *       16.5s HTTP 402 challenge ping
 *       21.5s EIP-3009 off-chain sign tick
 *       26.0s HTTP 200 OK emerald chord
 *       43.0s Kill-Switch engaged alert tone
 *       45.5s 403 BLOCKED atomic reject double-blip
 *       62.5s On-chain settlement split chime
 *       82.0s Closing CTA resolve chord
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const AUDIO_DIR = path.join(ROOT, "public", "audio");
const OUT_WAV = path.join(AUDIO_DIR, "demo-soundtrack.wav");

const DURATION_SECS = 90;
const SAMPLE_RATE = 48000;

function makeToneExpr(start, dur, freqs, amp, decay = 4.5) {
  const rel = `(t-${start.toFixed(3)})`;
  const gate = `between(t,${start.toFixed(3)},${(start + dur).toFixed(3)})`;
  const env = `sin(PI*${rel}/0.025)*(lt(${rel},0.025)) + exp(-${decay}*${rel})*(gte(${rel},0.025))`;
  const sum = freqs
    .map((f) => `sin(2*PI*${f}*${rel})`)
    .join("+");
  const norm = (amp / freqs.length).toFixed(5);
  return `${norm}*${gate}*(${env})*(${sum})`;
}

function buildExpression() {
  // Subtle ambient bed (~ -30 dB) with slow breath modulation + 1.5s fade-in / 2.2s fade-out.
  const fadeIn = `min(1,t/1.5)`;
  const fadeOut = `min(1,(${DURATION_SECS}-t)/2.2)`;
  const breath = `(0.72+0.28*sin(2*PI*0.18*t))`;
  const pulse = `(0.85+0.15*sin(2*PI*1.0*t))`;
  const bed = `0.026*${fadeIn}*${fadeOut}*${breath}*(0.65*sin(2*PI*110*t)+0.35*sin(2*PI*164.81*t)*${pulse})`;

  // Synced UI SFX cues.
  const cues = [
    // 0.4s: soft intro shimmer
    makeToneExpr(0.4, 0.9, [523.25, 659.25], 0.14, 3.2),
    // 16.5s: HTTP 402 challenge ping (amber)
    makeToneExpr(16.5, 0.45, [587.33], 0.15, 6.5),
    // 21.5s: EIP-3009 off-chain sign tick
    makeToneExpr(21.5, 0.25, [783.99], 0.13, 11.0),
    // 26.0s: HTTP 200 OK pleasant emerald chord
    makeToneExpr(26.0, 1.0, [523.25, 659.25, 783.99], 0.18, 3.1),
    // 43.0s: Kill-Switch engaged crisp crimson alert
    makeToneExpr(43.0, 0.55, [220.0, 311.13], 0.2, 5.0),
    // 45.5s: 403 BLOCKED double-blip
    makeToneExpr(45.5, 0.16, [196.0], 0.16, 12.0),
    makeToneExpr(45.72, 0.22, [174.61], 0.16, 10.0),
    // 62.5s: On-chain settlement split chime
    makeToneExpr(62.5, 1.1, [523.25, 783.99, 1046.5], 0.17, 2.8),
    // 82.0s: Closing CTA resolve chord
    makeToneExpr(82.0, 1.4, [440.0, 659.25, 880.0], 0.17, 2.2),
  ];

  return `${bed}+${cues.join("+")}`;
}

function main() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const monoExpr = buildExpression();
  const stereoExpr = `${monoExpr}|${monoExpr}`;

  console.log(`[audio] Synthesizing ${DURATION_SECS}s stereo 48kHz WAV via FFmpeg ...`);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${stereoExpr}':s=${SAMPLE_RATE}:d=${DURATION_SECS}:c=stereo`,
      "-af",
      "alimiter=limit=0.5:level=disabled",
      "-c:a",
      "pcm_s16le",
      OUT_WAV,
    ],
    { stdio: "inherit" },
  );

  const stat = fs.statSync(OUT_WAV);
  console.log(`[audio] Wrote ${path.relative(ROOT, OUT_WAV)} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`);
}

main();

