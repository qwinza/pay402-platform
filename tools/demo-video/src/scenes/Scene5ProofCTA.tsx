import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { LayoutFrame, ShieldLogo } from "../components/LayoutFrame";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, SCENES } from "../theme";

const PROOF_CARDS = [
  {
    title: "Slither Static Analysis",
    metric: evidence.metrics.slitherShort,
    detail: "0 High / 0 Medium / 0 Low across 102 detectors",
    accent: COLORS.emerald,
  },
  {
    title: "Foundry Smart Contracts",
    metric: `${evidence.metrics.foundryTests} Tests`,
    detail: evidence.metrics.foundryDetail,
    accent: COLORS.baseBlueLight,
  },
  {
    title: "Rust Core & Services",
    metric: `${evidence.metrics.rustTests} + ${evidence.metrics.proptestCases}`,
    detail: "Unit/integration tests + proptest fuzz cases",
    accent: "#38BDF8",
  },
  {
    title: "Dual Agent SDKs",
    metric: `${evidence.metrics.sdkTestsTotal} Tests`,
    detail: `${evidence.metrics.sdkTestsPython} Python (pytest) · ${evidence.metrics.sdkTestsTs} TypeScript (vitest)`,
    accent: "#A78BFA",
  },
  {
    title: "Hardened Containers",
    metric: `UID ${evidence.metrics.distrolessUid}`,
    detail: `Distroless non-root · ${evidence.metrics.trivyCves} Trivy CVEs`,
    accent: COLORS.emerald,
  },
  {
    title: "Live Public Registries",
    metric: "CI GREEN",
    detail: "PyPI 0.1.0b2 · npm @pay402-agent/sdk · BaseScan",
    accent: COLORS.baseBlueLight,
  },
] as const;

export const Scene5ProofCTA: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  // Part A (0-195) covers 78s contact-sheet frame (local 60).
  // Part B (195-420) covers 87s contact-sheet frame (local 330).
  const gridOut = interpolate(frame, [185, 210], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const ctaIn = interpolate(frame, [195, 222], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const ctaScale = spring({
    frame: Math.max(0, frame - 195),
    fps,
    config: { damping: 16, stiffness: 110 },
  });

  return (
    <LayoutFrame
      sceneTag="05 / 05"
      sceneLabel={frame < 200 ? "DevSecOps Proof" : "Install & Launch"}
      accentColor={COLORS.emerald}
      globalFrameOffset={SCENES.s5Start}
      caption="Open source & live today on PyPI and npm. Built for AI agents on Base."
    >
      {/* Part A: 6-Card DevSecOps Proof Grid */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: gridOut,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: 24,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 42, fontWeight: 900, letterSpacing: "-0.025em" }}>
            Audited, Tested &amp; CI-Verified
          </div>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 20,
              fontWeight: 800,
              color: COLORS.emeraldLight,
              backgroundColor: COLORS.emeraldSoft,
              border: `1.5px solid ${COLORS.emerald}88`,
              padding: "8px 20px",
              borderRadius: 999,
            }}
          >
            ● Pay402 DevSecOps CI — PASSING
          </div>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(3, 1fr)",
            gap: 22,
          }}
        >
          {PROOF_CARDS.map((card, i) => {
            const p = spring({
              frame: Math.max(0, frame - i * 6),
              fps,
              config: { damping: 16, stiffness: 120 },
            });
            return (
              <div
                key={card.title}
                style={{
                  opacity: p,
                  transform: `translateY(${interpolate(p, [0, 1], [22, 0])}px)`,
                  backgroundColor: COLORS.surface,
                  border: `1.5px solid ${card.accent}55`,
                  borderRadius: 18,
                  padding: "30px 28px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  minHeight: 225,
                  boxShadow: "0 18px 40px rgba(0,0,0,0.42)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: 22, fontWeight: 700, color: COLORS.textMuted }}>
                    {card.title}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 16,
                      fontWeight: 800,
                      color: COLORS.emeraldLight,
                      backgroundColor: COLORS.emeraldSoft,
                      borderRadius: 999,
                      padding: "4px 10px",
                    }}
                  >
                    PASS
                  </span>
                </div>
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 46,
                    fontWeight: 900,
                    color: card.accent,
                    letterSpacing: "-0.02em",
                    margin: "14px 0 8px",
                  }}
                >
                  {card.metric}
                </div>
                <div style={{ fontSize: 20, color: COLORS.textMuted, lineHeight: 1.35 }}>
                  {card.detail}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Part B: Clean Closing Install & CTA Screen */}
      {frame >= 190 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            opacity: ctaIn,
            transform: `scale(${interpolate(ctaScale, [0, 1], [0.96, 1])})`,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "center",
            gap: 30,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
            <ShieldLogo size={76} color={COLORS.baseBlue} />
            <div>
              <div
                style={{
                  fontSize: 78,
                  fontWeight: 900,
                  letterSpacing: "-0.035em",
                  lineHeight: 1,
                  color: COLORS.text,
                }}
              >
                Pay402{" "}
                <span style={{ color: COLORS.baseBlueLight, fontFamily: FONTS.mono, fontSize: 44 }}>
                  {evidence.release.version}
                </span>
              </div>
              <div style={{ fontSize: 28, color: COLORS.textMuted, marginTop: 8 }}>
                Ship autonomous AI payments on Base — safely bounded from day one.
              </div>
            </div>
          </div>

          {/* Install Command Boxes */}
          <div
            style={{
              width: "100%",
              maxWidth: 1580,
              display: "grid",
              gridTemplateColumns: "1.12fr 1fr",
              gap: 24,
            }}
          >
            <div
              style={{
                backgroundColor: "#0D1322",
                border: `2px solid #38BDF866`,
                borderRadius: 18,
                padding: "26px 30px",
              }}
            >
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 18,
                  fontWeight: 700,
                  color: "#38BDF8",
                  marginBottom: 12,
                }}
              >
                PYTHON SDK (PyPI)
              </div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 26,
                  fontWeight: 800,
                  color: COLORS.text,
                  backgroundColor: "#060A12",
                  border: `1px solid ${COLORS.borderBright}`,
                  borderRadius: 12,
                  padding: "18px 22px",
                  whiteSpace: "nowrap",
                }}
              >
                {evidence.release.pypiInstall}
              </div>
            </div>

            <div
              style={{
                backgroundColor: "#0D1322",
                border: `2px solid ${COLORS.emerald}66`,
                borderRadius: 18,
                padding: "26px 30px",
              }}
            >
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 18,
                  fontWeight: 700,
                  color: COLORS.emeraldLight,
                  marginBottom: 12,
                }}
              >
                TYPESCRIPT SDK (npm)
              </div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 26,
                  fontWeight: 800,
                  color: COLORS.text,
                  backgroundColor: "#060A12",
                  border: `1px solid ${COLORS.borderBright}`,
                  borderRadius: 12,
                  padding: "18px 22px",
                  whiteSpace: "nowrap",
                }}
              >
                {evidence.release.npmInstall}
              </div>
            </div>
          </div>

          {/* GitHub Repo Banner */}
          <div
            style={{
              background: "linear-gradient(90deg, rgba(0,82,255,0.22) 0%, rgba(16,185,129,0.22) 100%)",
              border: `2px solid ${COLORS.baseBlue}88`,
              borderRadius: 999,
              padding: "18px 44px",
              fontFamily: FONTS.mono,
              fontSize: 34,
              fontWeight: 800,
              color: COLORS.text,
              boxShadow: `0 0 40px ${COLORS.baseBlue}33`,
            }}
          >
            {evidence.release.repoShort}
          </div>

          {/* Footer Pills */}
          <div style={{ display: "flex", gap: 18 }}>
            {[
              "MIT License",
              "Verified on Base Sepolia",
              "Zero-Custody EIP-3009",
              "Base Builder Grants",
            ].map((item) => (
              <span
                key={item}
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 19,
                  fontWeight: 600,
                  color: COLORS.textMuted,
                  backgroundColor: "rgba(17,24,39,0.85)",
                  border: `1px solid ${COLORS.borderBright}`,
                  borderRadius: 999,
                  padding: "8px 20px",
                }}
              >
                {item}
              </span>
            ))}
          </div>
        </div>
      )}
    </LayoutFrame>
  );
};

