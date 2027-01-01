import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { COLORS, FONTS, LAYOUT, MOTION, TABULAR_NUMS } from "../theme";

export interface TerminalSegment {
  text: string;
  color?: string;
  weight?: number;
  highlight?: "accent" | "amber" | "emerald" | "vermilion";
}

export interface TerminalLine {
  atFrame: number;
  timestamp?: string;
  tag?: {
    text: string;
    color?: string;
    solidBg?: string;
  };
  text?: string;
  segments?: TerminalSegment[];
  color?: string;
  indent?: number;
  dividerBefore?: {
    color: string;
    label?: string;
  };
}

interface TerminalWindowProps {
  title: string;
  meta?: string;
  active?: boolean;
  embedded?: boolean;
  lines: TerminalLine[];
  fontSize?: number;
  lineGap?: number;
  style?: React.CSSProperties;
}

export const TerminalWindow: React.FC<TerminalWindowProps> = ({
  title,
  meta,
  active = false,
  embedded = false,
  lines,
  fontSize = 15,
  lineGap = 11,
  style,
}) => {
  const frame = useCurrentFrame();

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        backgroundColor: COLORS.surface,
        ...(embedded
          ? {}
          : {
              border: `1px solid ${COLORS.border}`,
              borderRadius: LAYOUT.radius,
            }),
        overflow: "hidden",
        minWidth: 0,
        minHeight: 0,
        ...style,
      }}
    >
      {/* Plain editorial header tab — no traffic-light dots */}
      <div
        style={{
          height: 44,
          backgroundColor: COLORS.surface,
          borderBottom: `1px solid ${COLORS.border}`,
          padding: "0 24px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          position: "relative",
          flexShrink: 0,
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: -1,
            height: 2,
            backgroundColor: active ? COLORS.accent : "transparent",
          }}
        />
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 14,
            fontWeight: 500,
            color: active ? COLORS.textPrimary : COLORS.textSecondary,
            letterSpacing: "-0.01em",
          }}
        >
          {title}
        </span>
        {meta && (
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 12,
              fontWeight: 400,
              color: COLORS.textMeta,
              letterSpacing: "0.04em",
              ...TABULAR_NUMS,
            }}
          >
            {meta}
          </span>
        )}
      </div>

      {/* Terminal body */}
      <div
        style={{
          flex: 1,
          padding: "22px 24px",
          fontFamily: FONTS.mono,
          fontSize,
          lineHeight: 1.55,
          display: "flex",
          flexDirection: "column",
          gap: lineGap,
          overflow: "hidden",
          ...TABULAR_NUMS,
        }}
      >
        {lines.map((line, idx) => {
          if (frame < line.atFrame) return null;
          const progress = interpolate(frame, [line.atFrame, line.atFrame + 8], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: MOTION.easeExpoOut,
          });
          const tx = interpolate(progress, [0, 1], [6, 0]);

          return (
            <React.Fragment key={`${idx}-${line.atFrame}`}>
              {line.dividerBefore && (
                <div
                  style={{
                    margin: "4px 0",
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    opacity: progress,
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      height: 1,
                      backgroundColor: line.dividerBefore.color,
                    }}
                  />
                  {line.dividerBefore.label && (
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        letterSpacing: "0.1em",
                        textTransform: "uppercase",
                        color: line.dividerBefore.color,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {line.dividerBefore.label}
                    </span>
                  )}
                  <div
                    style={{
                      width: 24,
                      height: 1,
                      backgroundColor: line.dividerBefore.color,
                    }}
                  />
                </div>
              )}

              <div
                style={{
                  opacity: progress,
                  transform: `translateX(${tx}px)`,
                  paddingLeft: (line.indent ?? 0) * 18,
                  display: "flex",
                  alignItems: "baseline",
                  gap: 12,
                  color: line.color ?? COLORS.textSubtitle,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {line.timestamp && (
                  <span
                    style={{
                      fontSize: Math.max(12, fontSize - 2),
                      color: COLORS.textDim,
                      width: 82,
                      flexShrink: 0,
                      ...TABULAR_NUMS,
                    }}
                  >
                    {line.timestamp}
                  </span>
                )}
                {line.tag && (
                  <span
                    style={{
                      fontSize: Math.max(11, fontSize - 3),
                      fontWeight: 600,
                      letterSpacing: "0.04em",
                      color: line.tag.solidBg
                        ? COLORS.textPrimary
                        : (line.tag.color ?? COLORS.textMeta),
                      backgroundColor: line.tag.solidBg ?? "transparent",
                      padding: line.tag.solidBg ? "1px 6px" : "0",
                      borderRadius: line.tag.solidBg ? 3 : 0,
                      minWidth: 56,
                      display: "inline-block",
                      flexShrink: 0,
                    }}
                  >
                    {line.tag.text}
                  </span>
                )}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                  {line.segments
                    ? line.segments.map((seg, sIdx) => {
                        if (seg.highlight === "accent") {
                          return (
                            <span
                              key={sIdx}
                              style={{
                                backgroundColor: COLORS.accent,
                                color: COLORS.textPrimary,
                                padding: "1px 6px",
                                borderRadius: 3,
                                fontWeight: seg.weight ?? 600,
                              }}
                            >
                              {seg.text}
                            </span>
                          );
                        }
                        const hlColor =
                          seg.highlight === "amber"
                            ? COLORS.amber
                            : seg.highlight === "emerald"
                              ? COLORS.emerald
                              : seg.highlight === "vermilion"
                                ? COLORS.vermilion
                                : seg.color;
                        return (
                          <span
                            key={sIdx}
                            style={{
                              color: hlColor,
                              fontWeight: seg.weight ?? (seg.highlight ? 600 : 400),
                            }}
                          >
                            {seg.text}
                          </span>
                        );
                      })
                    : line.text}
                </span>
              </div>
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
