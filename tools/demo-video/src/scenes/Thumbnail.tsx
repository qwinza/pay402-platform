import React from "react";
import { AbsoluteFill } from "remotion";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, TABULAR_NUMS } from "../theme";

const FOOTER_METRICS = [
  { value: "2.15 ms", label: "p95 proxy overhead" },
  { value: "95 / 100", label: "TOCTOU attacks blocked" },
  { value: "0 Findings", label: "Slither audit" },
  { value: "98.5 / 1.5 / 0", label: "Provider / Treasury / Residual" },
] as const;

export const Thumbnail: React.FC = () => {
  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.bg,
        fontFamily: FONTS.sans,
        color: COLORS.textPrimary,
        overflow: "hidden",
      }}
    >
      {/* Subtle 64px architectural hairline grid — zero radial glows */}
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(to right, ${COLORS.gridLine} 1px, transparent 1px), linear-gradient(to bottom, ${COLORS.gridLine} 1px, transparent 1px)`,
          backgroundSize: `${LAYOUT.gridSize}px ${LAYOUT.gridSize}px`,
        }}
      />

      {/* Minimal 2px top edge bar */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 2,
          backgroundColor: COLORS.borderSubtle,
        }}
      >
        <div
          style={{
            height: "100%",
            width: "34%",
            backgroundColor: COLORS.accent,
          }}
        />
      </div>

      {/* Main 2-column composition (Left 58% / Right 42%) above footer */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 200,
          display: "grid",
          gridTemplateColumns: "58fr 42fr",
          alignItems: "center",
        }}
      >
        {/* Left Column (58%) */}
        <div style={{ paddingLeft: 96, paddingRight: 64 }}>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 18,
              fontWeight: 500,
              letterSpacing: "0.1em",
              color: COLORS.textMeta,
              marginBottom: 28,
              ...TABULAR_NUMS,
            }}
          >
            PAY402 · {evidence.release.version} · BASE SEPOLIA
          </div>

          <h1
            style={{
              margin: 0,
              fontFamily: FONTS.sans,
              fontSize: 96,
              fontWeight: 700,
              letterSpacing: "-0.04em",
              lineHeight: 1.03,
              color: COLORS.textPrimary,
            }}
          >
            HTTP 402 Gateway
            <br />
            for AI Agents.
          </h1>

          <p
            style={{
              margin: "30px 0 0",
              fontFamily: FONTS.sans,
              fontSize: 28,
              fontWeight: 400,
              lineHeight: 1.38,
              letterSpacing: "-0.015em",
              color: COLORS.textSecondary,
              maxWidth: 760,
            }}
          >
            Non-custodial EIP-3009 settlement &amp; atomic wallet firewall.
          </p>
        </div>

        {/* Right Column (42%) — Sharp monochrome terminal cropped flush at right edge */}
        <div
          style={{
            height: 540,
            backgroundColor: COLORS.surface,
            border: `1px solid ${COLORS.border}`,
            borderRight: "none",
            borderRadius: "6px 0 0 6px",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          {/* Plain tab header — no traffic-light dots */}
          <div
            style={{
              height: 48,
              borderBottom: `1px solid ${COLORS.border}`,
              padding: "0 28px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexShrink: 0,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 15,
                fontWeight: 500,
                color: COLORS.textSecondary,
              }}
            >
              edge / pay402-proxy
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 13,
                color: COLORS.textDim,
              }}
            >
              base-sepolia
            </span>
          </div>

          {/* Protocol trace lines */}
          <div
            style={{
              flex: 1,
              padding: "40px 36px",
              fontFamily: FONTS.mono,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              ...TABULAR_NUMS,
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
              <div style={{ fontSize: 18, color: COLORS.textMeta }}>
                POST /mcp/weather · req_315a27ca
              </div>

              <div style={{ fontSize: 24, fontWeight: 500, color: COLORS.textPrimary }}>
                <span style={{ color: COLORS.amber, fontWeight: 700 }}>402</span> Payment Required
              </div>

              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 14,
                  fontSize: 22,
                  color: COLORS.textSecondary,
                }}
              >
                <span
                  style={{
                    backgroundColor: COLORS.accent,
                    color: COLORS.textPrimary,
                    fontSize: 18,
                    fontWeight: 600,
                    padding: "3px 10px",
                    borderRadius: 3,
                  }}
                >
                  EIP-3009
                </span>
                <span>Signed · 100,000 µUSDC</span>
              </div>

              <div style={{ fontSize: 24, fontWeight: 600, color: COLORS.textPrimary }}>
                <span style={{ color: COLORS.emerald }}>200 OK</span>
                <span style={{ color: COLORS.textMeta, fontWeight: 400 }}> · </span>
                <span>2.15 ms</span>
              </div>
            </div>

            {/* Sharp Kill-Switch divider & block */}
            <div
              style={{
                borderTop: `1px solid ${COLORS.border}`,
                paddingTop: 32,
              }}
            >
              <div
                style={{
                  borderLeft: `3px solid ${COLORS.vermilion}`,
                  paddingLeft: 20,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    fontSize: 22,
                    fontWeight: 700,
                    color: COLORS.vermilion,
                    letterSpacing: "0.02em",
                  }}
                >
                  KILL-SWITCH · 95 / 100 BLOCKED
                </div>
                <div style={{ fontSize: 17, color: COLORS.textSubtitle }}>
                  403 FIREWALL_POLICY_BLOCKED (&lt; 1 ms)
                </div>
                <div style={{ fontSize: 15, color: COLORS.textMeta }}>
                  Atomic Redis Lua · 0 USDC residual
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Footer Strip — 1px top hairline, zero boxes */}
      <div
        style={{
          position: "absolute",
          left: 96,
          right: 96,
          bottom: 64,
          borderTop: `1px solid ${COLORS.border}`,
          paddingTop: 30,
          display: "grid",
          gridTemplateColumns: "1fr 1.15fr 0.95fr 1.25fr",
        }}
      >
        {FOOTER_METRICS.map((m, idx) => (
          <div
            key={m.label}
            style={{
              paddingLeft: idx === 0 ? 0 : 34,
              paddingRight: 20,
              borderLeft: idx === 0 ? "none" : `1px solid ${COLORS.border}`,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 38,
                fontWeight: 600,
                letterSpacing: "-0.03em",
                color: COLORS.textPrimary,
                lineHeight: 1.05,
                ...TABULAR_NUMS,
              }}
            >
              {m.value}
            </div>
            <div
              style={{
                fontFamily: FONTS.sans,
                fontSize: 18,
                fontWeight: 400,
                color: COLORS.textMeta,
              }}
            >
              {m.label}
            </div>
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};
