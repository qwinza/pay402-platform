import React from "react";
import { Img, interpolate, staticFile, useCurrentFrame } from "remotion";
import { CaptureRecord } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION } from "../theme";

interface EvidenceFrameProps {
  capture?: CaptureRecord;
  urlLabel: string;
  label?: string;
  fallback: React.ReactNode;
  panDuration?: number;
  maxScale?: number;
  style?: React.CSSProperties;
}

export const EvidenceFrame: React.FC<EvidenceFrameProps> = ({
  capture,
  urlLabel,
  label = "RELEASE ARTIFACT",
  fallback,
  panDuration = 150,
  maxScale = 1.03,
  style,
}) => {
  const frame = useCurrentFrame();
  const useLive = Boolean(capture && capture.ok && !capture.fallback && capture.assetPath);

  const scale = interpolate(frame, [0, panDuration], [1.0, maxScale], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const translateY = interpolate(frame, [0, panDuration], [0, -8], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        backgroundColor: COLORS.surface,
        border: `1px solid ${COLORS.border}`,
        borderRadius: LAYOUT.radius,
        overflow: "hidden",
        ...style,
      }}
    >
      {/* Minimal browser bar — no traffic-light dots, no pills */}
      <div
        style={{
          height: 38,
          backgroundColor: COLORS.surface,
          borderBottom: `1px solid ${COLORS.border}`,
          padding: "0 18px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          flexShrink: 0,
        }}
      >
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 13,
            fontWeight: 400,
            color: COLORS.textMeta,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            minWidth: 0,
          }}
        >
          {urlLabel}
        </span>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 12,
            fontWeight: 500,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: COLORS.textDim,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          {label}
        </span>
      </div>

      {/* Content */}
      <div style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}>
        {useLive && capture?.assetPath ? (
          <Img
            src={staticFile(capture.assetPath)}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              objectPosition: "top center",
              transform: `scale(${scale}) translateY(${translateY}px)`,
              transformOrigin: "center top",
            }}
          />
        ) : (
          fallback
        )}
      </div>
    </div>
  );
};
