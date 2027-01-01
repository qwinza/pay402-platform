import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { TerminalLine, TerminalWindow } from "../components/TerminalWindow";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION, SCENES, TABULAR_NUMS } from "../theme";

export const Scene3Firewall: React.FC = () => {
  const frame = useCurrentFrame();

  // Kill-switch flips cleanly at exact second 0:43 (38s + 5s = local frame 150)
  const FREEZE_FRAME = 150;
  const isFrozen = frame >= FREEZE_FRAME;

  const toggleProg = interpolate(frame, [FREEZE_FRAME - 2, FREEZE_FRAME + 7], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  // Daily spend climbs from $2.00 to $4.00 across the 2 successful calls, then locks
  const spentCents = Math.round(
    isFrozen
      ? 400
      : frame < 20
        ? 200
        : frame < 70
          ? 300
          : 400,
  );
  const spentPct = (spentCents / 1000) * 100;
  const barWidth = interpolate(
    frame,
    [0, 20, 32, 70, 82],
    [20, 20, 30, 30, 40],
    {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: MOTION.easeExpoOut,
    },
  );
  const spentFormatted = `$${(spentCents / 100).toFixed(2)}`;

  const logLines: TerminalLine[] = [
    {
      atFrame: 20,
      timestamp: "00:40.112",
      tag: { text: "200 OK", color: COLORS.emerald },
      text: "POST /mcp/research · $1.00 · daily $3.00 / $10.00",
      color: COLORS.textSubtitle,
    },
    {
      atFrame: 70,
      timestamp: "00:41.408",
      tag: { text: "200 OK", color: COLORS.emerald },
      text: "POST /mcp/research · $1.00 · daily $4.00 / $10.00",
      color: COLORS.textSubtitle,
    },
    {
      atFrame: 115,
      timestamp: "00:42.840",
      tag: { text: "ALERT", color: COLORS.textSecondary },
      text: "prompt injection burst detected · repeating call",
      color: COLORS.textMeta,
    },
    {
      atFrame: FREEZE_FRAME + 2,
      dividerBefore: { color: COLORS.vermilion, label: "KILL-SWITCH ENGAGED · 00:43.000" },
      timestamp: "00:43.001",
      tag: { text: "FREEZE", color: COLORS.vermilion },
      text: 'redis SET fw:frozen:research-agent-prod "1"',
      color: COLORS.textPrimary,
    },
    {
      atFrame: 168,
      timestamp: "00:43.014",
      tag: { text: "403", color: COLORS.vermilion },
      segments: [
        { text: `${evidence.protocol.firewallErrorCode}`, color: COLORS.vermilion, weight: 600 },
        { text: ` · ${evidence.protocol.killSwitchReason} (< 1 ms)`, color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 184,
      timestamp: "00:43.890",
      tag: { text: "403", color: COLORS.vermilion },
      segments: [
        { text: `${evidence.protocol.firewallErrorCode}`, color: COLORS.vermilion, weight: 600 },
        { text: ` · ${evidence.protocol.killSwitchReason} (< 1 ms)`, color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 196,
      timestamp: "00:44.410",
      tag: { text: "LOCAL", color: COLORS.vermilion },
      segments: [
        { text: `${evidence.protocol.localErrorClass}: `, color: COLORS.vermilion, weight: 600 },
        { text: `${evidence.protocol.localErrorReason} (sign_calls=0)`, color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 245,
      timestamp: "00:46.200",
      tag: { text: "AUDIT", color: COLORS.textMeta },
      text: "audit_events appended · $0.00 drained post-freeze",
      color: COLORS.textMeta,
    },
    {
      atFrame: 295,
      timestamp: "00:47.910",
      tag: { text: "429", color: COLORS.textSecondary },
      text: `loop breaker active · ${evidence.protocol.localLoopReason}`,
      color: COLORS.textMeta,
    },
  ];

  const stripData = [
    { primary: "99 / 100 Replay Blocked", sub: "1 settled, 99 rejected (409)" },
    { primary: "95 / 100 TOCTOU Blocked", sub: "5 settled, 95 rejected (403)" },
    { primary: "Atomic Redis Lua", sub: "Single-roundtrip script" },
  ];

  return (
    <LayoutFrame
      chapter="03 — WALLET FIREWALL"
      globalFrameOffset={SCENES.s3Start}
      caption="Atomic Redis Lua firewall & instant Kill-Switch stop runaway loops before funds leave."
    >
      {/* 45% / 55% Split Layout */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "45fr 55fr",
          gap: 24,
        }}
      >
        {/* Left (45%): Sharp Control Plane UI (Linear/Vercel settings aesthetic) */}
        <div
          style={{
            backgroundColor: COLORS.surface,
            border: `1px solid ${COLORS.border}`,
            borderRadius: LAYOUT.radius,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            overflow: "hidden",
          }}
        >
          {/* Header */}
          <div
            style={{
              height: 44,
              borderBottom: `1px solid ${COLORS.border}`,
              padding: "0 24px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexShrink: 0,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 13,
                fontWeight: 500,
                color: COLORS.textSecondary,
              }}
            >
              policy / control-plane
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 12,
                fontWeight: 600,
                letterSpacing: "0.08em",
                color: isFrozen ? COLORS.vermilion : COLORS.textSecondary,
              }}
            >
              {isFrozen ? "FROZEN" : "ACTIVE"}
            </span>
          </div>

          <div
            style={{
              flex: 1,
              padding: "28px 28px 24px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            {/* Policy Identity */}
            <div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 12,
                  fontWeight: 500,
                  letterSpacing: "0.1em",
                  textTransform: "uppercase",
                  color: COLORS.textMeta,
                }}
              >
                POLICY
              </div>
              <div
                style={{
                  marginTop: 6,
                  fontFamily: FONTS.sans,
                  fontSize: 28,
                  fontWeight: 600,
                  letterSpacing: "-0.025em",
                  color: COLORS.textPrimary,
                }}
              >
                research-agent-prod
              </div>
              <div
                style={{
                  marginTop: 6,
                  fontFamily: FONTS.mono,
                  fontSize: 14,
                  color: COLORS.textMeta,
                  ...TABULAR_NUMS,
                }}
              >
                {evidence.onChain.payerShort}
              </div>

              {/* Monochrome Daily Budget Bar */}
              <div style={{ marginTop: 32 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "baseline",
                    marginBottom: 10,
                  }}
                >
                  <span style={{ fontSize: 15, color: COLORS.textSecondary }}>Daily budget</span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 15,
                      fontWeight: 500,
                      color: COLORS.textPrimary,
                      ...TABULAR_NUMS,
                    }}
                  >
                    {spentFormatted} / $10.00 ({Math.round(spentPct)}%)
                  </span>
                </div>
                <div
                  style={{
                    width: "100%",
                    height: 6,
                    backgroundColor: COLORS.borderSubtle,
                    borderRadius: 2,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${isFrozen ? 40 : barWidth}%`,
                      backgroundColor: COLORS.textPrimary,
                      borderRadius: 2,
                    }}
                  />
                </div>
              </div>

              {/* Hairline Settings Rows */}
              <div style={{ marginTop: 28 }}>
                {[
                  { label: "Per-call limit", value: "$1.00" },
                  { label: "Rate limit", value: "60 RPM" },
                  { label: "Loop threshold", value: "5 / 10s" },
                ].map((row) => (
                  <div
                    key={row.label}
                    style={{
                      borderTop: `1px solid ${COLORS.borderHairline}`,
                      padding: "14px 0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span style={{ fontSize: 15, color: COLORS.textSecondary }}>{row.label}</span>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 15,
                        fontWeight: 500,
                        color: COLORS.textPrimary,
                        ...TABULAR_NUMS,
                      }}
                    >
                      {row.value}
                    </span>
                  </div>
                ))}
                <div
                  style={{
                    borderTop: `1px solid ${COLORS.borderHairline}`,
                    padding: "14px 0",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <span style={{ fontSize: 15, color: COLORS.textSecondary }}>Redis key</span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 13,
                      fontWeight: 500,
                      color: isFrozen ? COLORS.vermilion : COLORS.textMeta,
                      ...TABULAR_NUMS,
                    }}
                  >
                    fw:frozen = {isFrozen ? '"1"' : '"0"'}
                  </span>
                </div>
              </div>
            </div>

            {/* Emergency Kill-Switch Toggle Row */}
            <div
              style={{
                borderTop: `1px solid ${COLORS.border}`,
                paddingTop: 22,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 20,
              }}
            >
              <div>
                <div
                  style={{
                    fontFamily: FONTS.sans,
                    fontSize: 17,
                    fontWeight: 600,
                    color: isFrozen ? COLORS.vermilion : COLORS.textPrimary,
                  }}
                >
                  Emergency Kill-Switch
                </div>
                <div
                  style={{
                    fontSize: 14,
                    color: COLORS.textMeta,
                    marginTop: 4,
                  }}
                >
                  Blocks all agent requests atomically in Redis Lua.
                </div>
              </div>

              {/* Sharp solid toggle — neutral -> #EF4444 without blinking/glow */}
              <div
                style={{
                  width: 60,
                  height: 32,
                  borderRadius: 4,
                  backgroundColor: isFrozen ? COLORS.vermilion : COLORS.border,
                  padding: 4,
                  position: "relative",
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 2,
                    backgroundColor: COLORS.textPrimary,
                    transform: `translateX(${toggleProg * 28}px)`,
                  }}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right (55%): Structured Monospace Log Stream */}
        <TerminalWindow
          title="stream / firewall-audit"
          meta="redis-lua · atomic"
          lines={logLines}
          fontSize={15}
          lineGap={15}
        />
      </div>

      {/* Bottom Anti-Ambiguity Data Strip — no boxes, hairline top + vertical dividers */}
      <div
        style={{
          marginTop: 28,
          borderTop: `1px solid ${COLORS.border}`,
          paddingTop: 22,
          paddingBottom: 6,
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          flexShrink: 0,
        }}
      >
        {stripData.map((item, idx) => (
          <div
            key={item.primary}
            style={{
              paddingLeft: idx === 0 ? 0 : 32,
              paddingRight: 24,
              borderLeft: idx === 0 ? "none" : `1px solid ${COLORS.border}`,
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                fontWeight: 600,
                letterSpacing: "-0.02em",
                color: COLORS.textPrimary,
                ...TABULAR_NUMS,
              }}
            >
              {item.primary}
            </span>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontSize: 14,
                color: COLORS.textMeta,
                ...TABULAR_NUMS,
              }}
            >
              {item.sub}
            </span>
          </div>
        ))}
      </div>
    </LayoutFrame>
  );
};
