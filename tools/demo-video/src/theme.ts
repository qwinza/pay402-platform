export const COLORS = {
  bg: "#0A0D14",
  bgDeep: "#06080D",
  surface: "#111827",
  surfaceElevated: "#151E2E",
  border: "#1F2937",
  borderBright: "#334155",
  text: "#F8FAFC",
  textMuted: "#94A3B8",
  textSubtle: "#64748B",
  baseBlue: "#0052FF",
  baseBlueLight: "#3B82F6",
  baseBlueSoft: "rgba(0, 82, 255, 0.16)",
  emerald: "#10B981",
  emeraldLight: "#34D399",
  emeraldSoft: "rgba(16, 185, 129, 0.14)",
  crimson: "#EF4444",
  crimsonLight: "#F87171",
  crimsonSoft: "rgba(239, 68, 68, 0.16)",
  amber: "#F59E0B",
  amberLight: "#FBBF24",
  amberSoft: "rgba(245, 158, 11, 0.14)",
} as const;

export const FONTS = {
  sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  mono: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
} as const;

export const LAYOUT = {
  width: 1920,
  height: 1080,
  fps: 30,
  durationInFrames: 2700,
  safeX: 64,
  safeTop: 64,
  safeBottom: 72,
  headerHeight: 56,
  lowerThirdHeight: 92,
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

