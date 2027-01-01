import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { EvidenceFrame } from "../components/EvidenceFrame";
import { LayoutFrame } from "../components/LayoutFrame";
import { evidence, getCapture } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION, TABULAR_NUMS } from "../theme";

const ARCH_NODES = [
  {
    index: "01",
    title: "AI Agent",
    subtitle: "Python / TS SDK",
    meta: "LocalWalletFirewall",
  },
  {
    index: "02",
    title: "Rust Proxy",
    subtitle: "pay402-proxy",
    meta: "HTTP 402 · SSRF Guard",
  },
  {
    index: "03",
    title: "Redis Lua Firewall",
    subtitle: "Atomic Script",
    meta: "Kill-Switch · Anti-Replay",
  },
  {
    index: "04",
    title: "Base PaymentSplitter",
    subtitle: "Base Sepolia (84532)",
    meta: "EIP-3009 USDC · 0 Custody",
  },
] as const;

const VerifiedReleaseFallback: React.FC = () => (
  <div
    style={{
      height: "100%",
      padding: "56px 64px",
      backgroundColor: COLORS.surface,
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
    }}
  >
    <div>
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 13,
          letterSpacing: "0.1em",
          textTransform: "uppercase",
          color: COLORS.textMeta,
        }}
      >
        {evidence.release.repoShort} · Release {evidence.release.version}
      </div>
      <div
        style={{
          marginTop: 16,
          fontSize: 56,
          fontWeight: 700,
          letterSpacing: "-0.035em",
          lineHeight: 1.05,
          color: COLORS.textPrimary,
        }}
      >
        Pay402 {evidence.release.version}
      </div>
      <div
        style={{
          marginTop: 16,
          fontSize: 22,
          color: COLORS.textSecondary,
          maxWidth: 920,
          lineHeight: 1.4,
        }}
      >
        Non-custodial HTTP 402 payment gateway &amp; atomic agent wallet firewall on Base.
      </div>
    </div>

    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(3, 1fr)",
        borderTop: `1px solid ${COLORS.border}`,
        paddingTop: 28,
        gap: 32,
      }}
    >
      {[
        { label: "PyPI SDK", value: "pay402-agent==0.1.0b2" },
        { label: "npm SDK", value: "@pay402-agent/sdk" },
        { label: "PaymentSplitter", value: evidence.onChain.paymentSplitterShort },
      ].map((item) => (
        <div key={item.label}>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 12,
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              color: COLORS.textMeta,
              marginBottom: 8,
            }}
          >
            {item.label}
          </div>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 18,
              color: COLORS.textPrimary,
              ...TABULAR_NUMS,
            }}
          >
            {item.value}
          </div>
        </div>
      ))}
    </div>
  </div>
);

export const Scene1Hook: React.FC = () => {
  const frame = useCurrentFrame();

  // Part A: 0:00-0:07 (0-210), Part B: 0:07-0:12 (210-360)
  const heroOpacity = interpolate(frame, [198, 212], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const releaseOpacity = interpolate(frame, [208, 224], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  const titleProg = interpolate(frame, [0, 22], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const titleY = interpolate(titleProg, [0, 1], [18, 0]);

  const ruleWidth = interpolate(frame, [14, 42], [0, 100], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  // Cycle active node gently across frames 45-205
  const activeIdx =
    frame < 45 ? -1 : Math.min(3, Math.floor(((frame - 45) / 145) * 4) % 4);

  const specOpacity = interpolate(frame, [62, 82], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  return (
    <LayoutFrame
      chapter="01 — ARCHITECTURE"
      globalFrameOffset={0}
      caption="Give AI agents spending power — without risking a wallet drain."
    >
      {/* Part A: Asymmetric 12-column editorial title & 4-node architecture */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: heroOpacity,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
        }}
      >
        {/* Top-left editorial block (spans ~8 of 12 cols) */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(12, 1fr)",
            columnGap: 24,
          }}
        >
          <div
            style={{
              gridColumn: "1 / span 9",
              opacity: titleProg,
              transform: `translateY(${titleY}px)`,
            }}
          >
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 13,
                fontWeight: 500,
                letterSpacing: "0.12em",
                color: COLORS.textMeta,
                marginBottom: 22,
                ...TABULAR_NUMS,
              }}
            >
              {evidence.release.version} · BASE SEPOLIA (84532)
            </div>

            <h1
              style={{
                margin: 0,
                fontFamily: FONTS.sans,
                fontSize: 108,
                fontWeight: 700,
                letterSpacing: "-0.035em",
                lineHeight: 1.05,
                color: COLORS.textPrimary,
              }}
            >
              Pay402
            </h1>

            <p
              style={{
                margin: "20px 0 0",
                fontFamily: FONTS.sans,
                fontSize: 28,
                fontWeight: 400,
                lineHeight: 1.38,
                letterSpacing: "-0.015em",
                color: COLORS.textSecondary,
                maxWidth: 1120,
              }}
            >
              Non-custodial HTTP 402 payment gateway &amp; wallet firewall on Base.
            </p>
          </div>
        </div>

        {/* Architectural hairline rule */}
        <div
          style={{
            marginTop: 56,
            marginBottom: 56,
            height: 1,
            width: `${ruleWidth}%`,
            backgroundColor: COLORS.border,
          }}
        />

        {/* Horizontal 4-node architecture flow with precision SVG connectors */}
        <div
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
          }}
        >
          {ARCH_NODES.map((node, i) => {
            const nodeStart = 20 + i * 10;
            const nodeProg = interpolate(frame, [nodeStart, nodeStart + 18], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
              easing: MOTION.easeExpoOut,
            });
            const nodeY = interpolate(nodeProg, [0, 1], [14, 0]);
            const isActive = activeIdx === i;

            // SVG connector stroke draws between node i and node i+1
            const connStart = 30 + i * 28;
            const connProg = interpolate(frame, [connStart, connStart + 26], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
              easing: MOTION.easeExpoOut,
            });
            const dashLen = 68;
            const dashOffset = dashLen * (1 - connProg);

            return (
              <React.Fragment key={node.index}>
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    opacity: nodeProg,
                    transform: `translateY(${nodeY}px)`,
                    backgroundColor: COLORS.surface,
                    border: `1px solid ${isActive ? COLORS.accent : COLORS.border}`,
                    borderRadius: LAYOUT.radius,
                    padding: "28px 26px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 13,
                      fontWeight: 600,
                      color: isActive ? COLORS.accent : COLORS.textDim,
                      letterSpacing: "0.08em",
                      ...TABULAR_NUMS,
                    }}
                  >
                    {node.index}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontSize: 23,
                      fontWeight: 600,
                      letterSpacing: "-0.02em",
                      color: COLORS.textPrimary,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {node.title}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 14,
                      fontWeight: 400,
                      color: COLORS.textSecondary,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {node.subtitle}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 13,
                      fontWeight: 400,
                      color: COLORS.textMeta,
                      marginTop: 6,
                      paddingTop: 12,
                      borderTop: `1px solid ${COLORS.borderHairline}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {node.meta}
                  </div>
                </div>

                {i < ARCH_NODES.length - 1 && (
                  <div
                    style={{
                      width: 68,
                      height: 24,
                      flexShrink: 0,
                      display: "flex",
                      alignItems: "center",
                      opacity: nodeProg,
                    }}
                  >
                    <svg width="68" height="24" viewBox="0 0 68 24" fill="none">
                      <line
                        x1="0"
                        y1="12"
                        x2="62"
                        y2="12"
                        stroke={COLORS.border}
                        strokeWidth="1.25"
                      />
                      <line
                        x1="0"
                        y1="12"
                        x2="62"
                        y2="12"
                        stroke={COLORS.accent}
                        strokeWidth="1.5"
                        strokeDasharray={dashLen}
                        strokeDashoffset={dashOffset}
                      />
                      <polyline
                        points="57,7 63,12 57,17"
                        stroke={connProg > 0.85 ? COLORS.accent : COLORS.textDim}
                        strokeWidth="1.25"
                        strokeLinecap="square"
                        strokeLinejoin="miter"
                      />
                    </svg>
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>

        {/* Quiet architectural invariants line — plain mono, zero pills */}
        <div
          style={{
            marginTop: 44,
            opacity: specOpacity,
            fontFamily: FONTS.mono,
            fontSize: 13,
            fontWeight: 400,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: COLORS.textMeta,
            ...TABULAR_NUMS,
          }}
        >
          MICRO-USDC INTEGER (10⁶) &nbsp;·&nbsp; ISOLATED RELAYER SIGNER &nbsp;·&nbsp; FAIL-CLOSED
          LUA &nbsp;·&nbsp; ZERO CUSTODY
        </div>
      </div>

      {/* Part B: 0:07-0:12 — Minimal browser frame with github-release.png (zoom 1.00 -> 1.03) */}
      {frame >= 206 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            opacity: releaseOpacity,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 1480,
              height: "100%",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <EvidenceFrame
              capture={getCapture("github-release")}
              urlLabel={evidence.release.releaseUrl}
              label="GITHUB RELEASE"
              fallback={<VerifiedReleaseFallback />}
              panDuration={150}
              maxScale={1.03}
              style={{ flex: 1 }}
            />
          </div>
        </div>
      )}
    </LayoutFrame>
  );
};
