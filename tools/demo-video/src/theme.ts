import type React from "react";
import { Easing } from "remotion";
import { FONT_MONO, FONT_SANS } from "./fonts";

export const COLORS = {
  bg: "#09090B",
  surface: "#111113",
  surfaceRecessed: "#0C0C0E",
  border: "#27272A",
  borderHairline: "#1E1E22",
  borderSubtle: "#18181B",
  gridLine: "rgba(255, 255, 255, 0.035)",
  textPrimary: "#FAFAFA",
  textSubtitle: "#E4E4E7",
  textSecondary: "#A1A1AA",
  textMeta: "#71717A",
  textDim: "#52525B",
  accent: "#0052FF",
  emerald: "#22C55E",
  vermilion: "#EF4444",
  amber: "#F59E0B",
} as const;

export const FONTS = {
  sans: FONT_SANS,
  mono: FONT_MONO,
} as const;

export const MOTION = {
  easeExpoOut: Easing.bezier(0.16, 1, 0.3, 1),
  springCrit: { damping: 200, stiffness: 180, mass: 1 },
} as const;

export const TABULAR_NUMS: React.CSSProperties = {
  fontVariantNumeric: "tabular-nums",
};

export const LAYOUT = {
  width: 1920,
  height: 1080,
  fps: 30,
  durationInFrames: 2700,
  marginX: 88,
  chapterTop: 44,
  topContent: 96,
  bottomContent: 120,
  subtitleBottom: 56,
  radius: 6,
  gridSize: 64,
} as const;

export const SCENES = {
  s1Start: 0,
  s1Dur: 360, // 0:00 - 0:12
  s2Start: 360,
  s2Dur: 780, // 0:12 - 0:38
  s3Start: 1140,
  s3Dur: 600, // 0:38 - 0:58
  s4Start: 1740,
  s4Dur: 540, // 0:58 - 1:16
  s5Start: 2280,
  s5Dur: 420, // 1:16 - 1:30
} as const;
