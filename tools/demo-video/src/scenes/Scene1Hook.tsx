import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { EvidenceFrame } from "../components/EvidenceFrame";
import { LayoutFrame } from "../components/LayoutFrame";
import { evidence, getCapture } from "../data/evidence";
import { COLORS, FONTS, SCENES } from "../theme";

const ARCH_NODES = [
  {
    title: "AI Agent",
    subtitle: "Python / TS SDK",
    meta: "LocalWalletFirewall",
    accent: "#38BDF8",
    badge: "SIGNER",
  },
  {
    title: "Rust Proxy",
    subtitle: "pay402-proxy",
    meta: "HTTP 402 · SSRF Guard",
    accent: COLORS.baseBlueLight,
    badge: "ZERO KEY",
  },
  {
    title: "Redis Lua Firewall",
    subtitle: "Atomic Enforcement",
    meta: "Kill-Switch · Anti-Replay",
    accent: COLORS.amber,
    badge: "< 1 ms",
  },
  {
    title: "PaymentSplitter",
    subtitle: "Base Sepolia (84532)",
    meta: "EIP-3009 USDC · 0 Rest",
    accent: COLORS.emerald,
    badge: "VERIFIED",
  },
] as const;

const VerifiedReleaseCard: React.FC = () => (
  <div
    style={{
      height: "100%",
      padding: "40px 48px",
      background: "linear-gradient(145deg, #0D1117 0%, #111827 100%)",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
    }}
  >
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 16, marginBottom: 18 }}>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 22,
            fontWeight: 800,
            color: COLORS.emeraldLight,
            backgroundColor: COLORS.emeraldSoft,
            border: `1px solid ${COLORS.emerald}66`,
            padding: "6px 16px",
            borderRadius: 999,
          }}
        >
          ● RELEASE PUBLISHED
        </span>
        <span style={{ fontFamily: FONTS.mono, fontSize: 22, color: COLORS.textMuted }}>
          {evidence.release.repoShort}
        </span>
      </div>

      <div style={{ fontSize: 52, fontWeight: 800, letterSpacing: "-0.025em", color: COLORS.text }}>
        Pay402 {evidence.release.version}
      </div>
      <div style={{ fontSize: 26, color: COLORS.textMuted, marginTop: 10 }}>
        Non-custodial HTTP 402 (x402) Gateway &amp; Atomic Agent Wallet Firewall on Base
      </div>
    </div>

    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 20 }}>
      {[
        { label: "PyPI SDK", value: "pay402-agent==0.1.0b2", color: "#38BDF8" },
        { label: "npm SDK", value: "@pay402-agent/sdk", color: COLORS.baseBlueLight },
        {
          label: "Base Sepolia Splitter",
          value: evidence.onChain.paymentSplitterShort,
          color: COLORS.emeraldLight,
        },
      ].map((item) => (
        <div
          key={item.label}
          style={{
            backgroundColor: "rgba(15, 23, 42, 0.9)",
            border: `1px solid ${COLORS.borderBright}`,
            borderRadius: 14,
            padding: "20px 24px",
          }}
        >
          <div style={{ fontSize: 18, color: COLORS.textSubtle, marginBottom: 8 }}>{item.label}</div>
          <div style={{ fontFamily: FONTS.mono, fontSize: 21, fontWeight: 700, color: item.color }}>
            {item.value}
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const Scene1Hook: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const heroOut = interpolate(frame, [205, 230], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const releaseIn = interpolate(frame, [215, 240], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const titleSpring = spring({
    frame,
    fps,
    config: { damping: 18, stiffness: 110 },
  });
  const titleY = interpolate(titleSpring, [0, 1], [32, 0]);

  const pulsePos = (frame % 90) / 90;

  return (
    <LayoutFrame
      sceneTag="01 / 05"
      sceneLabel="Hook & Architecture"
      accentColor={COLORS.baseBlue}
      globalFrameOffset={SCENES.s1Start}
      caption="Give AI agents spending power — without risking a wallet drain."
    >
      {/* Part A: Hero + Animated Architecture Flow */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: heroOut,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          gap: 38,
        }}
      >
        <div style={{ textAlign: "center", transform: `translateY(${titleY}px)` }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 12,
              backgroundColor: COLORS.baseBlueSoft,
              border: `1px solid ${COLORS.baseBlue}88`,
              borderRadius: 999,
              padding: "8px 22px",
              marginBottom: 22,
            }}
          >
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                backgroundColor: COLORS.emeraldLight,
              }}
            />
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 20,
                fontWeight: 700,
                color: COLORS.text,
                letterSpacing: "0.04em",
              }}
            >
              RELEASE {evidence.release.version} • BASE SEPOLIA VERIFIED
            </span>
          </div>

          <h1
            style={{
              margin: 0,
              fontSize: 96,
              fontWeight: 900,
              letterSpacing: "-0.04em",
              lineHeight: 1.02,
              background: "linear-gradient(135deg, #FFFFFF 0%, #93C5FD 55%, #34D399 100%)",
              WebkitBackgroundClip: "text",
              WebkitTextFillColor: "transparent",
            }}
          >
            Pay402 Gateway
          </h1>

          <p
            style={{
              margin: "18px auto 0",
              maxWidth: 1180,
              fontSize: 34,
              fontWeight: 500,
              color: COLORS.textMuted,
              lineHeight: 1.35,
            }}
          >
            Non-custodial <span style={{ color: COLORS.text, fontWeight: 700 }}>HTTP 402 (x402)</span>{" "}
            reverse proxy &amp; atomic{" "}
            <span style={{ color: COLORS.emeraldLight, fontWeight: 700 }}>Agent Wallet Firewall</span>{" "}
            on Base
          </p>
        </div>

        {/* 4-Node Animated Architecture Flow */}
        <div
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 14,
            marginTop: 8,
          }}
        >
          {ARCH_NODES.map((node, i) => {
            const nodeSpring = spring({
              frame: Math.max(0, frame - (16 + i * 14)),
              fps,
              config: { damping: 16, stiffness: 120 },
            });
            const nodeY = interpolate(nodeSpring, [0, 1], [28, 0]);
            const isLit = Math.floor(pulsePos * 4) === i;
            return (
              <React.Fragment key={node.title}>
                <div
                  style={{
                    flex: 1,
                    opacity: nodeSpring,
                    transform: `translateY(${nodeY}px) scale(${isLit ? 1.025 : 1})`,
                    backgroundColor: COLORS.surface,
                    border: `2px solid ${isLit ? node.accent : COLORS.borderBright}`,
                    borderRadius: 20,
                    padding: "26px 24px",
                    boxShadow: isLit
                      ? `0 0 36px ${node.accent}44, 0 18px 40px rgba(0,0,0,0.45)`
                      : "0 18px 40px rgba(0,0,0,0.4)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: 14,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 16,
                        fontWeight: 800,
                        color: node.accent,
                        backgroundColor: `${node.accent}1E`,
                        border: `1px solid ${node.accent}55`,
                        padding: "4px 10px",
                        borderRadius: 8,
                      }}
                    >
                      {node.badge}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontSize: 18,
                        color: COLORS.textSubtle,
                      }}
                    >
                      0{i + 1}
                    </span>
                  </div>
                  <div style={{ fontSize: 30, fontWeight: 800, color: COLORS.text }}>
                    {node.title}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 19,
                      color: node.accent,
                      marginTop: 6,
                    }}
                  >
                    {node.subtitle}
                  </div>
                  <div style={{ fontSize: 19, color: COLORS.textMuted, marginTop: 10 }}>
                    {node.meta}
                  </div>
                </div>

                {i < ARCH_NODES.length - 1 && (
                  <div
                    style={{
                      width: 54,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      position: "relative",
                      flexShrink: 0,
                      opacity: nodeSpring,
                    }}
                  >
                    <div
                      style={{
                        width: "100%",
                        height: 4,
                        borderRadius: 4,
                        backgroundColor: COLORS.borderBright,
                        overflow: "hidden",
                        position: "relative",
                      }}
                    >
                      <div
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          width: 24,
                          borderRadius: 4,
                          backgroundColor: node.accent,
                          boxShadow: `0 0 12px ${node.accent}`,
                          left: `${((frame * 2.2 + i * 18) % 60) - 10}px`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>

        {/* Key Invariant Pills */}
        <div
          style={{
            display: "flex",
            gap: 18,
            opacity: interpolate(frame, [65, 85], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            }),
          }}
        >
          {[
            "Zero Float Micro-USDC (10⁶)",
            "Process-Isolated Relayer Signer",
            "Fail-Closed Redis Lua Firewall",
            "Stateless EIP-3009 Settlement",
          ].map((pill) => (
            <div
              key={pill}
              style={{
                fontFamily: FONTS.mono,
                fontSize: 19,
                fontWeight: 600,
                color: COLORS.textMuted,
                backgroundColor: "rgba(17,24,39,0.85)",
                border: `1px solid ${COLORS.borderBright}`,
                borderRadius: 999,
                padding: "10px 22px",
              }}
            >
              ✓ {pill}
            </div>
          ))}
        </div>
      </div>

      {/* Part B: GitHub Release Showcase */}
      {frame >= 210 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            opacity: releaseIn,
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ fontSize: 30, fontWeight: 800, color: COLORS.text }}>
              Open-Source Release{" "}
              <span style={{ color: COLORS.baseBlueLight, fontFamily: FONTS.mono }}>
                {evidence.release.version}
              </span>
            </div>
            <div style={{ fontFamily: FONTS.mono, fontSize: 20, color: COLORS.emeraldLight }}>
              PyPI • npm • Base Sepolia Verified
            </div>
          </div>

          <EvidenceFrame
            capture={getCapture("github-release")}
            urlLabel={evidence.release.releaseUrl}
            fallback={<VerifiedReleaseCard />}
            panDuration={145}
            style={{ flex: 1 }}
          />
        </div>
      )}
    </LayoutFrame>
  );
};

