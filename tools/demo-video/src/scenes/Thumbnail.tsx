import React from "react";
import { AbsoluteFill } from "remotion";
import { ShieldLogo } from "../components/LayoutFrame";
import { evidence } from "../data/evidence";
import { COLORS, FONTS } from "../theme";

export const Thumbnail: React.FC = () => {
  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.bg,
        fontFamily: FONTS.sans,
        color: COLORS.text,
        overflow: "hidden",
      }}
    >
      {/* Background grid & radial glows */}
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(to right, rgba(148,163,184,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(148,163,184,0.05) 1px, transparent 1px)`,
          backgroundSize: "64px 64px",
        }}
      />
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse 65% 55% at 18% 20%, rgba(0,82,255,0.34) 0%, transparent 65%), radial-gradient(ellipse 55% 55% at 85% 80%, rgba(16,185,129,0.22) 0%, transparent 65%)`,
        }}
      />

      <div
        style={{
          position: "absolute",
          inset: 72,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
        }}
      >
        {/* Top Row */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
            <ShieldLogo size={54} color={COLORS.baseBlue} />
            <span style={{ fontSize: 38, fontWeight: 900, letterSpacing: "-0.025em" }}>Pay402</span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 24,
                fontWeight: 700,
                color: COLORS.baseBlueLight,
                backgroundColor: COLORS.baseBlueSoft,
                border: `1.5px solid ${COLORS.baseBlue}88`,
                padding: "6px 18px",
                borderRadius: 999,
              }}
            >
              {evidence.release.version}
            </span>
          </div>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 24,
              fontWeight: 800,
              color: COLORS.emeraldLight,
              backgroundColor: COLORS.emeraldSoft,
              border: `1.5px solid ${COLORS.emerald}88`,
              padding: "10px 24px",
              borderRadius: 999,
            }}
          >
            ● LIVE ON BASE SEPOLIA
          </span>
        </div>

        {/* Hero Headline */}
        <div>
          <div
            style={{
              fontSize: 108,
              fontWeight: 900,
              lineHeight: 1.02,
              letterSpacing: "-0.04em",
              background: "linear-gradient(135deg, #FFFFFF 0%, #93C5FD 55%, #34D399 100%)",
              WebkitBackgroundClip: "text",
              WebkitTextFillColor: "transparent",
            }}
          >
            HTTP 402 Gateway
            <br />
            for AI Agents.
          </div>
          <div
            style={{
              fontSize: 40,
              fontWeight: 600,
              color: COLORS.textMuted,
              marginTop: 26,
            }}
          >
            Atomic Redis Lua Firewall · Instant Kill-Switch · Stateless EIP-3009 USDC
          </div>
        </div>

        {/* Bottom Metric Pills */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 22 }}>
          {[
            { label: "p95 OVERHEAD", value: "2.15 ms", color: COLORS.emeraldLight },
            { label: "TOCTOU BLOCKED", value: "5 / 95", color: COLORS.crimsonLight },
            { label: "SLITHER AUDIT", value: "0H / 0M / 0L", color: COLORS.baseBlueLight },
            { label: "ON-CHAIN SPLIT", value: "98.5 / 1.5 / 0", color: COLORS.emeraldLight },
          ].map((m) => (
            <div
              key={m.label}
              style={{
                backgroundColor: "rgba(17,24,39,0.92)",
                border: `1.5px solid ${m.color}66`,
                borderRadius: 18,
                padding: "22px 26px",
              }}
            >
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 18,
                  fontWeight: 700,
                  color: COLORS.textSubtle,
                }}
              >
                {m.label}
              </div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 40,
                  fontWeight: 900,
                  color: m.color,
                  marginTop: 6,
                }}
              >
                {m.value}
              </div>
            </div>
          ))}
        </div>
      </div>
    </AbsoluteFill>
  );
};

