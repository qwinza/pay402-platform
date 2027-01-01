import React from "react";
import { Img, interpolate, staticFile, useCurrentFrame } from "remotion";
import { CaptureRecord } from "../data/evidence";
import { COLORS, FONTS } from "../theme";

interface EvidenceFrameProps {
  capture?: CaptureRecord;
  urlLabel: string;
  liveBadge?: string;
  fallback: React.ReactNode;
  panDuration?: number;
  style?: React.CSSProperties;
}

export const EvidenceFrame: React.FC<EvidenceFrameProps> = ({
  capture,
  urlLabel,
  liveBadge = "LIVE CAPTURE",
  fallback,
  panDuration = 140,
  style,
}) => {
  const frame = useCurrentFrame();
  const useLive = Boolean(capture && capture.ok && !capture.fallback && capture.assetPath);

  const scale = interpolate(frame, [0, panDuration], [1.0, 1.05], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const translateY = interpolate(frame, [0, panDuration], [0, -18], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        backgroundColor: COLORS.surface,
        border: `1px solid ${COLORS.borderBright}`,
        borderRadius: 18,
        overflow: "hidden",
        boxShadow: "0 24px 60px rgba(0,0,0,0.52)",
        ...style,
      }}
    >
      {/* Browser bar */}
      <div
        style={{
          height: 46,
          backgroundColor: "#141C2B",
          borderBottom: `1px solid ${COLORS.border}`,
          padding: "0 18px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <span
            style={{ width: 11, height: 11, borderRadius: "50%", backgroundColor: "#475569" }}
          />
          <span
            style={{ width: 11, height: 11, borderRadius: "50%", backgroundColor: "#475569" }}
          />
          <span
            style={{ width: 11, height: 11, borderRadius: "50%", backgroundColor: "#475569" }}
          />
          <div
            style={{
              marginLeft: 12,
              backgroundColor: "#0A0F1A",
              border: `1px solid ${COLORS.border}`,
              borderRadius: 8,
              padding: "4px 14px",
              fontFamily: FONTS.mono,
              fontSize: 15,
              color: COLORS.textMuted,
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {urlLabel}
          </div>
        </div>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 14,
            fontWeight: 700,
            whiteSpace: "nowrap",
            flexShrink: 0,
            marginLeft: 12,
            color: useLive ? COLORS.emeraldLight : COLORS.baseBlueLight,
            backgroundColor: useLive ? COLORS.emeraldSoft : COLORS.baseBlueSoft,
            border: `1px solid ${useLive ? COLORS.emerald : COLORS.baseBlue}66`,
            padding: "4px 12px",
            borderRadius: 999,
            letterSpacing: "0.04em",
          }}
        >
          {useLive ? liveBadge : "VERIFIED EVIDENCE"}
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

