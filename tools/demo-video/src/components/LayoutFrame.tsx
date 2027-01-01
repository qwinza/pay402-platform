import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import { COLORS, FONTS, LAYOUT, MOTION } from "../theme";

interface LayoutFrameProps {
  chapter: string;
  caption: string;
  globalFrameOffset?: number;
  children: React.ReactNode;
}

export const LayoutFrame: React.FC<LayoutFrameProps> = ({
  chapter,
  caption,
  globalFrameOffset = 0,
  children,
}) => {
  const localFrame = useCurrentFrame();
  const globalFrame = globalFrameOffset + localFrame;
  const progressPct = interpolate(
    globalFrame,
    [0, LAYOUT.durationInFrames],
    [0, 100],
    { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
  );

  const subtitleProgress = interpolate(localFrame, [0, 14], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const subtitleY = interpolate(subtitleProgress, [0, 1], [8, 0]);

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.bg,
        fontFamily: FONTS.sans,
        color: COLORS.textPrimary,
        overflow: "hidden",
      }}
    >
      {/* Subtle 64px architectural hairline grid */}
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(to right, ${COLORS.gridLine} 1px, transparent 1px), linear-gradient(to bottom, ${COLORS.gridLine} 1px, transparent 1px)`,
          backgroundSize: `${LAYOUT.gridSize}px ${LAYOUT.gridSize}px`,
        }}
      />

      {/* (a) 2px top progress bar — Base Blue on #18181B */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 2,
          backgroundColor: COLORS.borderSubtle,
          zIndex: 20,
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${progressPct}%`,
            backgroundColor: COLORS.accent,
          }}
        />
      </div>

      {/* (b) Minimal chapter marker (top-left) */}
      <div
        style={{
          position: "absolute",
          top: LAYOUT.chapterTop,
          left: LAYOUT.marginX,
          fontFamily: FONTS.mono,
          fontSize: 13,
          fontWeight: 500,
          letterSpacing: "0.12em",
          textTransform: "uppercase",
          color: COLORS.textMeta,
          fontVariantNumeric: "tabular-nums",
          zIndex: 10,
        }}
      >
        {chapter}
      </div>

      {/* Main Content Slot */}
      <div
        style={{
          position: "absolute",
          top: LAYOUT.topContent,
          left: LAYOUT.marginX,
          right: LAYOUT.marginX,
          bottom: LAYOUT.bottomContent,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {children}
      </div>

      {/* (c) Plain editorial subtitle — zero box, zero border */}
      <div
        style={{
          position: "absolute",
          left: LAYOUT.marginX,
          right: LAYOUT.marginX,
          bottom: LAYOUT.subtitleBottom,
          opacity: subtitleProgress,
          transform: `translateY(${subtitleY}px)`,
          zIndex: 10,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: 26,
            fontWeight: 400,
            lineHeight: 1.3,
            letterSpacing: "-0.01em",
            color: COLORS.textSubtitle,
          }}
        >
          {caption}
        </div>
      </div>
    </AbsoluteFill>
  );
};
