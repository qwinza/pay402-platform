import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { TerminalLine, TerminalWindow } from "../components/TerminalWindow";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, SCENES } from "../theme";

export const Scene3Firewall: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  // Kill-switch flips BEFORE 45s contact sheet frame (45s - 38s = 7s = frame 210 local).
  const isFrozen = frame >= 140;
  const flash = isFrozen
    ? interpolate(frame, [140, 152, 175], [0, 1, 0.35], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      })
    : 0;

  const spentPct = isFrozen
    ? 60
    : interpolate(frame, [20, 130], [20, 60], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      });
  const spentUsd = isFrozen
    ? "6.00"
    : (2 + interpolate(frame, [20, 130], [0, 4], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })).toFixed(2);

  const cursorOpacity = interpolate(frame, [95, 110, 148, 165], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const clickScale = frame >= 134 && frame <= 146 ? 0.94 : 1;

  const cardPop = spring({
    frame: Math.max(0, frame - 200),
    fps,
    config: { damping: 16, stiffness: 120 },
  });

  const agentLines: TerminalLine[] = [
    {
      atFrame: 15,
      text: "[AGENT] Prompt injection detected -> loop attack",
      color: COLORS.amberLight,
      badge: { text: "ATTACK", bg: COLORS.amberSoft, fg: COLORS.amberLight },
    },
    {
      atFrame: 40,
      text: "POST /mcp/data (repeat #1) ... 200 OK ($1.00)",
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 65,
      text: "POST /mcp/data (repeat #2) ... 200 OK ($1.00)",
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 95,
      text: "POST /mcp/data (repeat #3) ... $6.00 / $10.00 spent",
      indent: 1,
      color: COLORS.amberLight,
    },
    {
      atFrame: 150,
      text: "REDIS fw:frozen:{policy_id} = \"1\" (atomic)",
      color: COLORS.crimsonLight,
      bold: true,
      badge: { text: "FREEZE", bg: COLORS.crimsonSoft, fg: COLORS.crimsonLight },
    },
    {
      atFrame: 175,
      text: `HTTP 403 ${evidence.protocol.firewallErrorCode}`,
      color: COLORS.crimsonLight,
      bold: true,
      badge: { text: "403", bg: COLORS.crimsonSoft, fg: COLORS.crimsonLight },
    },
    {
      atFrame: 192,
      text: `reason: "${evidence.protocol.killSwitchReason}"  (< 1 ms)`,
      indent: 1,
      color: "#FCA5A5",
    },
    {
      atFrame: 220,
      text: "POST /mcp/drain (amount: 50_000_000 micro-USDC)",
      color: COLORS.textMuted,
    },
    {
      atFrame: 242,
      text: `${evidence.protocol.localErrorClass}: ${evidence.protocol.localErrorReason}`,
      color: COLORS.crimsonLight,
      bold: true,
      badge: { text: "LOCAL", bg: COLORS.crimsonSoft, fg: COLORS.crimsonLight },
    },
    {
      atFrame: 262,
      text: "sign_calls=0  |  private key NEVER touched",
      indent: 1,
      color: COLORS.emeraldLight,
    },
    {
      atFrame: 300,
      text: `Loop breaker: ${evidence.protocol.localLoopReason} (429)`,
      color: COLORS.amberLight,
      badge: { text: "429", bg: COLORS.amberSoft, fg: COLORS.amberLight },
    },
    {
      atFrame: 340,
      text: "Result: $0.00 drained • audit_events logged",
      color: COLORS.emeraldLight,
      bold: true,
      badge: { text: "SAFE", bg: COLORS.emeraldSoft, fg: COLORS.emeraldLight },
    },
  ];

  return (
    <LayoutFrame
      sceneTag="03 / 05"
      sceneLabel="Atomic Wallet Firewall & Kill-Switch"
      accentColor={isFrozen ? COLORS.crimson : COLORS.emerald}
      globalFrameOffset={SCENES.s3Start}
      caption="Atomic Redis Lua firewall & instant Kill-Switch stop runaway loops before funds leave."
    >
      {/* Main Split Screen */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "1.02fr 1fr",
          gap: 24,
        }}
      >
        {/* Left: Authentic Pay402 Operator Dashboard Mockup (mirrors apps/dashboard/src/app/firewall/page.tsx) */}
        <div
          style={{
            backgroundColor: "#0D1322",
            border: `2px solid ${isFrozen ? COLORS.crimson : COLORS.borderBright}`,
            borderRadius: 18,
            padding: "26px 28px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            position: "relative",
            boxShadow: isFrozen
              ? `0 0 ${40 + flash * 45}px rgba(239,68,68,${0.25 + flash * 0.3})`
              : "0 20px 50px rgba(0,0,0,0.5)",
          }}
        >
          {/* Dashboard Header */}
          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                borderBottom: `1px solid ${COLORS.border}`,
                paddingBottom: 14,
                marginBottom: 20,
              }}
            >
              <div>
                <div style={{ fontSize: 26, fontWeight: 800, color: COLORS.text }}>
                  Agent Wallet Firewall
                </div>
                <div style={{ fontSize: 17, color: COLORS.textMuted, marginTop: 2 }}>
                  apps/dashboard • Live Redis Control Plane
                </div>
              </div>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 16,
                  fontWeight: 700,
                  padding: "6px 14px",
                  borderRadius: 999,
                  backgroundColor: isFrozen ? COLORS.crimsonSoft : COLORS.emeraldSoft,
                  color: isFrozen ? COLORS.crimsonLight : COLORS.emeraldLight,
                  border: `1px solid ${isFrozen ? COLORS.crimson : COLORS.emerald}88`,
                }}
              >
                {isFrozen ? "● FROZEN (KILL-SWITCH)" : "● ACTIVE"}
              </span>
            </div>

            {/* Policy Card */}
            <div
              style={{
                borderRadius: 16,
                border: `1.5px solid ${isFrozen ? "rgba(244,63,94,0.55)" : COLORS.borderBright}`,
                backgroundColor: isFrozen ? "rgba(136,19,55,0.2)" : "rgba(15,23,42,0.7)",
                padding: "22px 24px",
                position: "relative",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 26, fontWeight: 800, color: COLORS.text }}>
                    research-agent-prod
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 19,
                      color: COLORS.textMuted,
                      marginTop: 6,
                    }}
                  >
                    {evidence.onChain.payerShort}
                  </div>
                </div>

                {/* Instant Kill-Switch Button */}
                <div style={{ position: "relative" }}>
                  <div
                    style={{
                      transform: `scale(${clickScale})`,
                      backgroundColor: isFrozen ? COLORS.crimson : "#E11D48",
                      color: "#FFFFFF",
                      fontSize: 19,
                      fontWeight: 800,
                      padding: "13px 22px",
                      borderRadius: 12,
                      letterSpacing: "0.02em",
                      boxShadow: isFrozen
                        ? "0 0 28px rgba(239,68,68,0.8)"
                        : "0 6px 18px rgba(225,29,72,0.45)",
                      border: isFrozen ? "2px solid #FCA5A5" : "2px solid transparent",
                    }}
                  >
                    {isFrozen ? "KILL-SWITCH ENGAGED" : "Instant Kill-Switch"}
                  </div>

                  {/* Animated Operator Cursor */}
                  {cursorOpacity > 0 && (
                    <div
                      style={{
                        position: "absolute",
                        top: 28,
                        left: 110,
                        opacity: cursorOpacity,
                        fontSize: 32,
                        filter: "drop-shadow(0 4px 10px rgba(0,0,0,0.7))",
                      }}
                    >
                      <svg width="34" height="34" viewBox="0 0 24 24" fill="#FFFFFF" stroke="#0A0D14" strokeWidth="1.5">
                        <path d="M5 3l14 9-6.5 1.5L9.5 21z" />
                      </svg>
                    </div>
                  )}
                </div>
              </div>

              {/* Daily Spend Bar */}
              <div style={{ marginTop: 22 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 19,
                    marginBottom: 8,
                  }}
                >
                  <span style={{ color: COLORS.textMuted }}>Daily Spend (live Redis)</span>
                  <span style={{ fontFamily: FONTS.mono, fontWeight: 700, color: COLORS.text }}>
                    ${spentUsd} / $10.00 ({Math.round(spentPct)}%)
                  </span>
                </div>
                <div
                  style={{
                    height: 14,
                    width: "100%",
                    borderRadius: 999,
                    backgroundColor: "#1E293B",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${spentPct}%`,
                      backgroundColor: isFrozen ? COLORS.crimson : COLORS.emerald,
                      borderRadius: 999,
                    }}
                  />
                </div>
              </div>

              {/* Policy Limits Row */}
              <div
                style={{
                  marginTop: 20,
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 1fr)",
                  gap: 12,
                }}
              >
                {[
                  { label: "Max / Call", val: "$1.00" },
                  { label: "Rate Limit", val: "60 RPM" },
                  { label: "Loop Breaker", val: "5 / 10s" },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      backgroundColor: "rgba(9,13,22,0.85)",
                      border: `1px solid ${COLORS.border}`,
                      borderRadius: 10,
                      padding: "12px 14px",
                    }}
                  >
                    <div style={{ fontSize: 16, color: COLORS.textSubtle }}>{stat.label}</div>
                    <div
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 22,
                        fontWeight: 800,
                        color: COLORS.text,
                        marginTop: 4,
                      }}
                    >
                      {stat.val}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Redis Sync Status Bar */}
          <div
            style={{
              marginTop: 18,
              borderRadius: 12,
              backgroundColor: isFrozen ? COLORS.crimsonSoft : "rgba(15,23,42,0.85)",
              border: `1px solid ${isFrozen ? COLORS.crimson : COLORS.border}`,
              padding: "14px 18px",
              fontFamily: FONTS.mono,
              fontSize: 19,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <span style={{ color: isFrozen ? "#FCA5A5" : COLORS.textMuted }}>
              fw:frozen:research-agent-prod
            </span>
            <span
              style={{
                fontWeight: 800,
                color: isFrozen ? COLORS.crimsonLight : COLORS.emeraldLight,
              }}
            >
              {isFrozen ? '"1"  (BLOCKING ALL CALLS)' : '"0"  (ARMED)'}
            </span>
          </div>
        </div>

        {/* Right: Agent Terminal Immediately Blocked */}
        <TerminalWindow
          title="runaway-agent (blocked)"
          subtitle={isFrozen ? "403 BLOCKED" : "LIVE ATTACK"}
          accentColor={isFrozen ? COLORS.crimson : COLORS.amber}
          lines={agentLines}
        />
      </div>

      {/* Bottom Adversarial Stress-Test Metrics */}
      <div
        style={{
          marginTop: 18,
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: 18,
          flexShrink: 0,
          opacity: interpolate(cardPop, [0, 1], [0.75, 1]),
        }}
      >
        {[
          {
            label: "100-WAY REPLAY STORM (SEC-01)",
            value: evidence.metrics.replayStorm,
            sub: evidence.metrics.replayStormDetail,
            color: COLORS.crimsonLight,
          },
          {
            label: "100-WAY TOCTOU DRAIN (SEC-02)",
            value: evidence.metrics.toctouStorm,
            sub: evidence.metrics.toctouStormDetail,
            color: COLORS.crimsonLight,
          },
          {
            label: "ENFORCEMENT ENGINE",
            value: "Atomic Lua",
            sub: "Single-roundtrip Redis script (no GET/SET race)",
            color: COLORS.baseBlueLight,
          },
        ].map((m) => (
          <div
            key={m.label}
            style={{
              backgroundColor: COLORS.surface,
              border: `1px solid ${m.color}55`,
              borderRadius: 14,
              padding: "14px 22px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 15,
                  fontWeight: 700,
                  color: COLORS.textSubtle,
                }}
              >
                {m.label}
              </div>
              <div style={{ fontSize: 17, color: COLORS.textMuted, marginTop: 2 }}>{m.sub}</div>
            </div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 28,
                fontWeight: 900,
                color: m.color,
                whiteSpace: "nowrap",
                flexShrink: 0,
                marginLeft: 14,
              }}
            >
              {m.value}
            </div>
          </div>
        ))}
      </div>
    </LayoutFrame>
  );
};

