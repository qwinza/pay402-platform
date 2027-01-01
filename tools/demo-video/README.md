# Pay402 Demo Video Pipeline (`v0.1.0-beta.2`)

Isolated TypeScript + Remotion + FFmpeg workspace for generating the 90-second launch & Base Builder Grants demo video (`1920x1080`, `30 fps`, H.264 `yuv420p`, AAC stereo, `< 25 MB`).

This workspace is intentionally excluded from `pnpm-workspace.yaml`, Cargo, and root CI.

## Commands

```bash
npm install --no-audit --no-fund
npm run collect      # Capture public web evidence + write src/data/evidence.json
npm run audio        # Synthesize 90s stereo ambient bed + UI SFX WAV via FFmpeg
npm run typecheck    # Strict TypeScript check
npm run render       # Full pipeline: collect -> audio -> Remotion -> FFmpeg -> thumbnail -> contact sheet -> ffprobe QA
npm run studio       # Open interactive Remotion Studio preview
```

Pass `--skip-collect` to reuse the existing `src/data/evidence.json` and screenshots:

```bash
node scripts/render-pipeline.mjs --skip-collect
```

## Outputs (`out/`, gitignored)

- `out/pay402-demo-90s-1080p.mp4` — Final 90.0s MP4 (`libx264`, `yuv420p`, `+faststart`, `aac`, `< 25 MB`)
- `out/pay402-demo-thumbnail.png` — 1920x1080 cover thumbnail
- `out/pay402-demo-contact-sheet.png` — 3x2 visual QA grid (`5s, 22s, 45s, 64s, 78s, 87s`)

