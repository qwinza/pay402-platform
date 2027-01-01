import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION, SCENES, TABULAR_NUMS } from "../theme";

const AUDIT_ROWS = [
  { label: "Static Analysis (Slither)", value: "0 High / 0 Medium / 0 Low" },
  { label: "Smart Contract Tests (Foundry)", value: "31 passed" },
  { label: "Core & Fuzzing (Rust + Proptest)", value: "62 unit + 12,500 fuzz cases" },
  { label: "Client SDK Test Suite", value: "33 passed (21 Python · 12 TS)" },
  {
    label: "Container Hardening (Distroless UID 65532)",
    value: "0 HIGH / CRITICAL Trivy CVEs",
  },
] as const;

export const Scene5ProofCTA: React.FC = () => {
  const frame = useCurrentFrame();

  // Part A: 1:16-1:22 (local 0-180), Part B: 1:22-1:30 (local 180-420)
  const ledgerOpacity = interpolate(frame, [168, 182], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const outroOpacity = interpolate(frame, [178, 196], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const outroY = interpolate(outroOpacity, [0, 1], [14, 0]);

  return (
    <LayoutFrame
      chapter="05 — VERIFICATION & INSTALL"
      globalFrameOffset={SCENES.s5Start}
      caption="Open source & live today on PyPI and npm. Built for AI agents on Base."
    >
      {/* Part A: Monograph Verification & Audit Spec Sheet (no cards, no PASS pills) */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          opacity: ledgerOpacity,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            marginBottom: 40,
          }}
        >
          <h2
            style={{
              margin: 0,
              fontFamily: FONTS.sans,
              fontSize: 44,
              fontWeight: 600,
              letterSpacing: "-0.03em",
              lineHeight: 1.1,
              color: COLORS.textPrimary,
            }}
          >
            Verification &amp; Audit Ledger
          </h2>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 13,
              fontWeight: 500,
              letterSpacing: "0.1em",
              color: COLORS.textMeta,
              ...TABULAR_NUMS,
            }}
          >
            {evidence.release.version} · DEVSECOPS CI
          </span>
        </div>

        <div style={{ width: "100%" }}>
          {AUDIT_ROWS.map((row, i) => {
            const rowStart = 6 + i * 7;
            const rowProg = interpolate(frame, [rowStart, rowStart + 14], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
              easing: MOTION.easeExpoOut,
            });
            const rowY = interpolate(rowProg, [0, 1], [8, 0]);

            return (
              <div
                key={row.label}
                style={{
                  borderTop: `1px solid ${COLORS.border}`,
                  borderBottom:
                    i === AUDIT_ROWS.length - 1 ? `1px solid ${COLORS.border}` : "none",
                  padding: "30px 0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  opacity: rowProg,
                  transform: `translateY(${rowY}px)`,
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontSize: 23,
                    fontWeight: 500,
                    color: COLORS.textSecondary,
                  }}
                >
                  {row.label}
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 23,
                    fontWeight: 600,
                    color: COLORS.textPrimary,
                    letterSpacing: "-0.015em",
                    ...TABULAR_NUMS,
                  }}
                >
                  {row.value}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Part B: Minimal Clean Install Outro */}
      {frame >= 176 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            opacity: outroOpacity,
            transform: `translateY(${outroY}px)`,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "flex-start",
          }}
        >
          {/* Wordmark */}
          <div style={{ display: "flex", alignItems: "baseline", gap: 22 }}>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontSize: 96,
                fontWeight: 700,
                letterSpacing: "-0.04em",
                lineHeight: 1.0,
                color: COLORS.textPrimary,
              }}
            >
              Pay402
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                fontWeight: 400,
                color: COLORS.textMeta,
                ...TABULAR_NUMS,
              }}
            >
              {evidence.release.version}
            </span>
          </div>

          {/* Two clean command blocks */}
          <div
            style={{
              marginTop: 48,
              width: "100%",
              maxWidth: 820,
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            {[
              { cmd: evidence.release.pypiInstall, registry: "PyPI" },
              { cmd: evidence.release.npmInstall, registry: "npm" },
            ].map((item) => (
              <div
                key={item.cmd}
                style={{
                  backgroundColor: COLORS.surface,
                  border: `1px solid ${COLORS.border}`,
                  borderRadius: LAYOUT.radius,
                  padding: "20px 26px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 24,
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 22,
                    fontWeight: 500,
                    color: COLORS.textPrimary,
                    whiteSpace: "nowrap",
                    ...TABULAR_NUMS,
                  }}
                >
                  <span style={{ color: COLORS.textMeta, marginRight: 14 }}>$</span>
                  {item.cmd}
                </div>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 13,
                    fontWeight: 500,
                    letterSpacing: "0.06em",
                    color: COLORS.textDim,
                  }}
                >
                  {item.registry}
                </span>
              </div>
            ))}
          </div>

          {/* Base Blue accent rule + GitHub URL */}
          <div
            style={{
              marginTop: 48,
              width: 32,
              height: 2,
              backgroundColor: COLORS.accent,
            }}
          />
          <div
            style={{
              marginTop: 18,
              fontFamily: FONTS.mono,
              fontSize: 24,
              fontWeight: 500,
              color: COLORS.textPrimary,
              letterSpacing: "-0.01em",
            }}
          >
            {evidence.release.repoShort}
          </div>
          <div
            style={{
              marginTop: 10,
              fontFamily: FONTS.mono,
              fontSize: 14,
              color: COLORS.textMeta,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
            }}
          >
            MIT License · Base Sepolia Verified
          </div>
        </div>
      )}
    </LayoutFrame>
  );
};
