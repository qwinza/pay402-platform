import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { COLORS, FONTS } from "../theme";

export interface TerminalLine {
  atFrame: number;
  text: string;
  color?: string;
  badge?: {
    text: string;
    bg: string;
    fg: string;
    border?: string;
  };
  indent?: number;
  bold?: boolean;
}

interface TerminalWindowProps {
  title: string;
  subtitle?: string;
  accentColor?: string;
  lines: TerminalLine[];
  style?: React.CSSProperties;
}

export const TerminalWindow: React.FC<TerminalWindowProps> = ({
  title,
  subtitle,
  accentColor = COLORS.baseBlue,
  lines,
  style,
}) => {
  const frame = useCurrentFrame();

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        backgroundColor: "#0B101A",
        border: `1px solid ${COLORS.borderBright}`,
        borderRadius: 18,
        overflow: "hidden",
        boxShadow: "0 20px 50px rgba(0,0,0,0.5)",
        ...style,
      }}
    >
      {/* Window chrome */}
      <div
        style={{
          height: 50,
          backgroundColor: "#131B2A",
          borderBottom: `1px solid ${COLORS.border}`,
          padding: "0 20px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span
            style={{ width: 13, height: 13, borderRadius: "50%", backgroundColor: "#EF4444" }}
          />
          <span
            style={{ width: 13, height: 13, borderRadius: "50%", backgroundColor: "#F59E0B" }}
          />
          <span
            style={{ width: 13, height: 13, borderRadius: "50%", backgroundColor: "#10B981" }}
          />
          <span
            style={{
              marginLeft: 12,
              fontFamily: FONTS.mono,
              fontSize: 20,
              fontWeight: 700,
              color: COLORS.text,
            }}
          >
            {title}
          </span>
        </div>
        {subtitle && (
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 16,
              fontWeight: 600,
              color: accentColor,
              backgroundColor: `${accentColor}1A`,
              border: `1px solid ${accentColor}44`,
              padding: "3px 10px",
              borderRadius: 999,
            }}
          >
            {subtitle}
          </span>
        )}
      </div>

      {/* Terminal body */}
      <div
        style={{
          flex: 1,
          padding: "20px 24px",
          fontFamily: FONTS.mono,
          fontSize: 22,
          lineHeight: 1.52,
          display: "flex",
          flexDirection: "column",
          gap: 7,
          overflow: "hidden",
        }}
      >
        {lines.map((line, idx) => {
          if (frame < line.atFrame) return null;
          const opacity = interpolate(frame, [line.atFrame, line.atFrame + 8], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          const tx = interpolate(frame, [line.atFrame, line.atFrame + 8], [8, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          return (
            <div
              key={`${idx}-${line.atFrame}`}
              style={{
                opacity,
                transform: `translateX(${tx}px)`,
                paddingLeft: (line.indent ?? 0) * 20,
                display: "flex",
                alignItems: "center",
                gap: 10,
                color: line.color ?? "#E2E8F0",
                fontWeight: line.bold ? 700 : 500,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {line.badge && (
                <span
                  style={{
                    fontSize: 16,
                    fontWeight: 800,
                    padding: "2px 9px",
                    borderRadius: 6,
                    backgroundColor: line.badge.bg,
                    color: line.badge.fg,
                    border: `1px solid ${line.badge.border ?? line.badge.fg}55`,
                    flexShrink: 0,
                  }}
                >
                  {line.badge.text}
                </span>
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{line.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};

