import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { EvidenceFrame } from "../components/EvidenceFrame";
import { LayoutFrame } from "../components/LayoutFrame";
import { evidence, getCapture } from "../data/evidence";
import { COLORS, FONTS, SCENES } from "../theme";

const VerifiedBaseScanCard: React.FC = () => (
  <div
    style={{
      height: "100%",
      padding: "28px 32px",
      background: "linear-gradient(155deg, #0D1422 0%, #0A101C 100%)",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
    }}
  >
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ fontSize: 28, fontWeight: 800, color: COLORS.text }}>
          BaseScan Sepolia <span style={{ color: COLORS.textMuted, fontSize: 20 }}>(chainId 84532)</span>
        </div>
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 16,
            fontWeight: 800,
            color: COLORS.emeraldLight,
            backgroundColor: COLORS.emeraldSoft,
            border: `1px solid ${COLORS.emerald}66`,
            padding: "5px 12px",
            borderRadius: 999,
          }}
        >
          ✓ VERIFIED
        </span>
      </div>

      <div style={{ marginTop: 22, display: "flex", flexDirection: "column", gap: 16 }}>
        {[
          {
            label: "PaymentSplitter Contract",
            value: evidence.onChain.paymentSplitter,
            color: COLORS.baseBlueLight,
          },
          {
            label: "Circle USDC (Official EIP-3009)",
            value: evidence.onChain.circleUsdc,
            color: COLORS.text,
          },
          {
            label: "Canary Tx Hash ($0.10 / 100,000 µUSDC)",
            value: evidence.onChain.canaryTxHash,
            color: COLORS.emeraldLight,
          },
        ].map((row) => (
          <div
            key={row.label}
            style={{
              backgroundColor: "rgba(15,23,42,0.85)",
              border: `1px solid ${COLORS.borderBright}`,
              borderRadius: 12,
              padding: "14px 18px",
            }}
          >
            <div style={{ fontSize: 16, color: COLORS.textSubtle, marginBottom: 4 }}>
              {row.label}
            </div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 17,
                fontWeight: 700,
                color: row.color,
                wordBreak: "break-all",
              }}
            >
              {row.value}
            </div>
          </div>
        ))}
      </div>
    </div>

    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginTop: 18 }}>
      <div
        style={{
          backgroundColor: COLORS.emeraldSoft,
          border: `1px solid ${COLORS.emerald}55`,
          borderRadius: 12,
          padding: "14px 18px",
        }}
      >
        <div style={{ fontSize: 15, color: COLORS.emeraldLight }}>STATUS</div>
        <div style={{ fontFamily: FONTS.mono, fontSize: 24, fontWeight: 800, color: COLORS.text }}>
          Success (0x1)
        </div>
      </div>
      <div
        style={{
          backgroundColor: COLORS.baseBlueSoft,
          border: `1px solid ${COLORS.baseBlue}66`,
          borderRadius: 12,
          padding: "14px 18px",
        }}
      >
        <div style={{ fontSize: 15, color: COLORS.baseBlueLight }}>BLOCK</div>
        <div style={{ fontFamily: FONTS.mono, fontSize: 24, fontWeight: 800, color: COLORS.text }}>
          {evidence.onChain.blockNumber.toLocaleString()}
        </div>
      </div>
    </div>
  </div>
);

export const Scene4OnChain: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const barProgress = interpolate(frame, [40, 130], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const payerIn = spring({ frame: Math.max(0, frame - 10), fps, config: { damping: 16 } });
  const splitterIn = spring({ frame: Math.max(0, frame - 35), fps, config: { damping: 16 } });
  const outputsIn = spring({ frame: Math.max(0, frame - 70), fps, config: { damping: 16 } });

  const showTx = frame >= 260;
  const activeCapture = showTx ? getCapture("basescan-tx") : getCapture("basescan-contract");
  const activeUrl = showTx
    ? `https://sepolia.basescan.org/tx/${evidence.onChain.canaryTxHash}`
    : `https://sepolia.basescan.org/address/${evidence.onChain.paymentSplitter}#code`;

  return (
    <LayoutFrame
      sceneTag="04 / 05"
      sceneLabel="Verified Base Sepolia Settlement"
      accentColor={COLORS.emerald}
      globalFrameOffset={SCENES.s4Start}
      caption="Stateless on-chain settlement on Base Sepolia: 98.5% provider, 1.5% treasury, zero custody."
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "1fr 1.05fr",
          gap: 24,
        }}
      >
        {/* Left: BaseScan Explorer Proof (live screenshot or verified card fallback) */}
        <EvidenceFrame
          capture={activeCapture}
          urlLabel={activeUrl}
          fallback={<VerifiedBaseScanCard />}
          panDuration={220}
        />

        {/* Right: Animated $0.10 (100,000 micro-USDC) Stateless Split Flow */}
        <div
          style={{
            backgroundColor: COLORS.surface,
            border: `1px solid ${COLORS.borderBright}`,
            borderRadius: 18,
            padding: "28px 30px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
          }}
        >
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 28, fontWeight: 800, color: COLORS.text }}>
                Canary Split Flow — <span style={{ color: COLORS.emeraldLight }}>$0.10 USDC</span>
              </div>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 16,
                  fontWeight: 700,
                  color: COLORS.baseBlueLight,
                  backgroundColor: COLORS.baseBlueSoft,
                  border: `1px solid ${COLORS.baseBlue}66`,
                  padding: "5px 12px",
                  borderRadius: 999,
                }}
              >
                feeBps: {evidence.onChain.feeBps}
              </span>
            </div>

            {/* Payer Source */}
            <div
              style={{
                marginTop: 22,
                opacity: payerIn,
                transform: `translateY(${interpolate(payerIn, [0, 1], [16, 0])}px)`,
                backgroundColor: "#0D1524",
                border: `1.5px solid ${COLORS.borderBright}`,
                borderRadius: 14,
                padding: "18px 22px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <div>
                <div style={{ fontSize: 17, color: COLORS.textSubtle }}>PAYER WALLET</div>
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 20,
                    fontWeight: 700,
                    color: COLORS.text,
                    marginTop: 4,
                  }}
                >
                  {evidence.onChain.payerShort}
                </div>
              </div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 30,
                  fontWeight: 900,
                  color: COLORS.crimsonLight,
                }}
              >
                -100,000 µUSDC
              </div>
            </div>

            {/* Animated Connector Arrow */}
            <div style={{ display: "flex", justifyContent: "center", margin: "10px 0" }}>
              <div
                style={{
                  width: 4,
                  height: 30,
                  backgroundColor: COLORS.baseBlue,
                  borderRadius: 4,
                  boxShadow: `0 0 12px ${COLORS.baseBlue}`,
                }}
              />
            </div>

            {/* Stateless PaymentSplitter */}
            <div
              style={{
                opacity: splitterIn,
                background: "linear-gradient(135deg, rgba(0,82,255,0.22) 0%, rgba(16,185,129,0.12) 100%)",
                border: `2px solid ${COLORS.baseBlue}`,
                borderRadius: 14,
                padding: "18px 22px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 16,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontSize: 15,
                    color: COLORS.baseBlueLight,
                    whiteSpace: "nowrap",
                  }}
                >
                  PaymentSplitter.settle() • EIP-3009
                </div>
                <div
                  style={{
                    fontSize: 22,
                    fontWeight: 800,
                    color: COLORS.text,
                    marginTop: 5,
                    whiteSpace: "nowrap",
                  }}
                >
                  Atomic Stateless Split (Zero Custody)
                </div>
              </div>
              <div
                style={{
                  textAlign: "center",
                  fontFamily: FONTS.mono,
                  backgroundColor: "#0A0D14",
                  border: `1px solid ${COLORS.emerald}66`,
                  borderRadius: 10,
                  padding: "8px 16px",
                  flexShrink: 0,
                }}
              >
                <div style={{ fontSize: 13, color: COLORS.textSubtle }}>RESIDUAL</div>
                <div style={{ fontSize: 24, fontWeight: 900, color: COLORS.emeraldLight }}>0</div>
              </div>
            </div>

            {/* Split Bars */}
            <div
              style={{
                marginTop: 22,
                opacity: outputsIn,
                display: "flex",
                flexDirection: "column",
                gap: 16,
              }}
            >
              {/* Provider 98.5% */}
              <div
                style={{
                  backgroundColor: "#0D1524",
                  border: `1.5px solid ${COLORS.emerald}66`,
                  borderRadius: 14,
                  padding: "16px 20px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 10,
                  }}
                >
                  <div>
                    <span style={{ fontSize: 21, fontWeight: 800, color: COLORS.text }}>
                      Provider
                    </span>{" "}
                    <span style={{ fontFamily: FONTS.mono, fontSize: 17, color: COLORS.textMuted }}>
                      {evidence.onChain.providerShort}
                    </span>
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 26,
                      fontWeight: 900,
                      color: COLORS.emeraldLight,
                    }}
                  >
                    +98,500 ({evidence.onChain.providerPct})
                  </div>
                </div>
                <div
                  style={{
                    height: 16,
                    borderRadius: 999,
                    backgroundColor: "#1E293B",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${98.5 * barProgress}%`,
                      backgroundColor: COLORS.emerald,
                      borderRadius: 999,
                      boxShadow: `0 0 14px ${COLORS.emerald}`,
                    }}
                  />
                </div>
              </div>

              {/* Treasury 1.5% */}
              <div
                style={{
                  backgroundColor: "#0D1524",
                  border: `1.5px solid ${COLORS.baseBlue}66`,
                  borderRadius: 14,
                  padding: "16px 20px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 10,
                  }}
                >
                  <div>
                    <span style={{ fontSize: 21, fontWeight: 800, color: COLORS.text }}>
                      Treasury
                    </span>{" "}
                    <span style={{ fontFamily: FONTS.mono, fontSize: 17, color: COLORS.textMuted }}>
                      {evidence.onChain.treasuryShort}
                    </span>
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 26,
                      fontWeight: 900,
                      color: COLORS.baseBlueLight,
                    }}
                  >
                    +1,500 ({evidence.onChain.treasuryPct})
                  </div>
                </div>
                <div
                  style={{
                    height: 16,
                    borderRadius: 999,
                    backgroundColor: "#1E293B",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${Math.max(3, 1.5 * 6) * barProgress}%`,
                      backgroundColor: COLORS.baseBlue,
                      borderRadius: 999,
                      boxShadow: `0 0 14px ${COLORS.baseBlue}`,
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div
            style={{
              marginTop: 18,
              borderTop: `1px solid ${COLORS.border}`,
              paddingTop: 14,
              display: "flex",
              justifyContent: "space-between",
              fontFamily: FONTS.mono,
              fontSize: 18,
              color: COLORS.textMuted,
            }}
          >
            <span>Conservation: 98,500 + 1,500 = 100,000 ✓</span>
            <span style={{ color: COLORS.emeraldLight, fontWeight: 700 }}>
              Splitter At Rest: 0 USDC
            </span>
          </div>
        </div>
      </div>
    </LayoutFrame>
  );
};

