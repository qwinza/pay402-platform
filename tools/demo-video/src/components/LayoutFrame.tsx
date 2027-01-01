import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { COLORS, FONTS, LAYOUT } from "../theme";

interface LayoutFrameProps {
  sceneTag: string;
  sceneLabel: string;
  accentColor?: string;
  caption: string;
  globalFrameOffset?: number;
  children: React.ReactNode;
}

export const ShieldLogo: React.FC<{ size?: number; color?: string }> = ({
  size = 34,
  color = COLORS.baseBlue,
}) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: Math.round(size * 0.28),
      background: `linear-gradient(135deg, ${color}33 0%, ${COLORS.emerald}22 100%)`,
      border: `1.5px solid ${color}88`,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      boxShadow: `0 0 20px ${color}33`,
      flexShrink: 0,
    }}
  >
    <svg
      width={Math.round(size * 0.56)}
      height={Math.round(size * 0.56)}
      viewBox="0 0 24 24"
      fill="none"
      stroke={COLORS.text}
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 2.25 4.5 5.625v6.75c0 4.55 3.195 8.76 7.5 9.875 4.305-1.115 7.5-5.325 7.5-9.875v-6.75L12 2.25Z" />
      <path d="m9.5 12 1.8 1.8 3.6-3.8" stroke={COLORS.emeraldLight} />
    </svg>
  </div>
);

export const LayoutFrame: React.FC<LayoutFrameProps> = ({
  sceneTag,
  sceneLabel,
  accentColor = COLORS.baseBlue,
  caption,
  globalFrameOffset = 0,
  children,
}) => {
  const localFrame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const globalFrame = globalFrameOffset + localFrame;
  const progressPct = interpolate(
    globalFrame,
    [0, LAYOUT.durationInFrames],
    [0, 100],
    { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
  );

  const captionEntrance = spring({
    frame: localFrame,
    fps,
    config: { damping: 20, stiffness: 120, mass: 0.7 },
  });
  const captionY = interpolate(captionEntrance, [0, 1], [18, 0]);
  const captionOpacity = interpolate(localFrame, [0, 12], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.bg,
        fontFamily: FONTS.sans,
        color: COLORS.text,
        overflow: "hidden",
      }}
    >
      {/* Subtle engineering dot/line grid */}
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(to right, rgba(148,163,184,0.045) 1px, transparent 1px), linear-gradient(to bottom, rgba(148,163,184,0.045) 1px, transparent 1px)`,
          backgroundSize: "56px 56px",
        }}
      />

      {/* Ambient radial lighting */}
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse 68% 50% at 15% 8%, ${accentColor}20 0%, transparent 65%), radial-gradient(ellipse 52% 45% at 88% 85%, ${COLORS.emerald}14 0%, transparent 68%)`,
        }}
      />

      {/* Global Top Progress Bar */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 5,
          backgroundColor: "rgba(255,255,255,0.07)",
          zIndex: 20,
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${progressPct}%`,
            background: `linear-gradient(90deg, ${COLORS.baseBlue} 0%, ${COLORS.emerald} 100%)`,
            boxShadow: `0 0 12px ${COLORS.baseBlue}`,
          }}
        />
      </div>

      {/* Main Safe-Area Container */}
      <div
        style={{
          position: "absolute",
          top: LAYOUT.safeTop - 16,
          left: LAYOUT.safeX,
          right: LAYOUT.safeX,
          bottom: LAYOUT.safeBottom,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Top Bar */}
        <div
          style={{
            height: LAYOUT.headerHeight,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 20,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <ShieldLogo size={36} color={accentColor} />
            <span
              style={{
                fontSize: 26,
                fontWeight: 800,
                letterSpacing: "-0.02em",
                color: COLORS.text,
              }}
            >
              Pay402
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 18,
                fontWeight: 600,
                color: COLORS.baseBlueLight,
                backgroundColor: COLORS.baseBlueSoft,
                border: `1px solid ${COLORS.baseBlue}55`,
                padding: "4px 12px",
                borderRadius: 999,
              }}
            >
              v0.1.0-beta.2
            </span>
            <div
              style={{
                width: 1,
                height: 22,
                backgroundColor: COLORS.borderBright,
                margin: "0 6px",
              }}
            />
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 18,
                fontWeight: 700,
                color: accentColor,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
              }}
            >
              {sceneTag}
            </span>
            <span
              style={{
                fontSize: 20,
                fontWeight: 600,
                color: COLORS.textMuted,
              }}
            >
              {sceneLabel}
            </span>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              fontFamily: FONTS.mono,
              fontSize: 18,
              color: COLORS.textMuted,
              backgroundColor: "rgba(17, 24, 39, 0.85)",
              border: `1px solid ${COLORS.border}`,
              padding: "8px 16px",
              borderRadius: 999,
            }}
          >
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                backgroundColor: COLORS.emerald,
                boxShadow: `0 0 10px ${COLORS.emerald}`,
              }}
            />
            <span>Base Sepolia • EIP-3009</span>
          </div>
        </div>

        {/* Scene Body */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            position: "relative",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {children}
        </div>

        {/* Consistent Lower-Third Caption (>= 34px, mute-friendly) */}
        <div
          style={{
            marginTop: 22,
            height: LAYOUT.lowerThirdHeight,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            backgroundColor: "rgba(17, 24, 39, 0.92)",
            border: `1px solid ${COLORS.borderBright}`,
            borderLeft: `6px solid ${accentColor}`,
            borderRadius: 16,
            padding: "0 30px",
            boxShadow: "0 16px 40px rgba(0,0,0,0.45)",
            transform: `translateY(${captionY}px)`,
            opacity: captionOpacity,
          }}
        >
          <span
            style={{
              fontSize: 34,
              fontWeight: 700,
              lineHeight: 1.2,
              letterSpacing: "-0.015em",
              color: COLORS.text,
            }}
          >
            {caption}
          </span>
        </div>
      </div>
    </AbsoluteFill>
  );
};

