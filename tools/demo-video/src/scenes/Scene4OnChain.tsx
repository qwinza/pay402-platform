import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION, SCENES, TABULAR_NUMS } from "../theme";

const LEDGER_ROWS = [
  {
    item: "Payer Debit",
    account: evidence.onChain.payerShort,
    allocation: "Authorized debit",
    amount: "-100,000 µUSDC",
    usd: "-$0.10",
    amountColor: COLORS.textPrimary,
  },
  {
    item: "Provider Settlement",
    account: evidence.onChain.providerShort,
    allocation: "98.5%",
    amount: "+98,500 µUSDC",
    usd: "+$0.0985",
    amountColor: COLORS.emerald,
  },
  {
    item: "Protocol Treasury",
    account: evidence.onChain.treasuryShort,
    allocation: "1.5%",
    amount: "+1,500 µUSDC",
    usd: "+$0.0015",
    amountColor: COLORS.textSubtitle,
  },
  {
    item: "Contract Residual",
    account: evidence.onChain.paymentSplitterShort,
    allocation: "Zero Custody",
    amount: "0 µUSDC",
    usd: "$0.00",
    amountColor: COLORS.textPrimary,
  },
] as const;

export const Scene4OnChain: React.FC = () => {
  const frame = useCurrentFrame();

  const sheetIn = interpolate(frame, [0, 18], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });
  const sheetY = interpolate(sheetIn, [0, 1], [14, 0]);

  const barProg = interpolate(frame, [20, 95], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  return (
    <LayoutFrame
      chapter="04 — ON-CHAIN SETTLEMENT"
      globalFrameOffset={SCENES.s4Start}
      caption="Stateless on-chain settlement on Base Sepolia: 98.5% provider, 1.5% treasury, zero custody."
    >
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {/* Single calm Stripe/Paradigm-style Settlement Receipt */}
        <div
          style={{
            width: "100%",
            maxWidth: 1520,
            backgroundColor: COLORS.surface,
            border: `1px solid ${COLORS.border}`,
            borderRadius: LAYOUT.radius,
            opacity: sheetIn,
            transform: `translateY(${sheetY}px)`,
            overflow: "hidden",
          }}
        >
          {/* Header & Contract Metadata */}
          <div
            style={{
              padding: "32px 44px",
              borderBottom: `1px solid ${COLORS.border}`,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-end",
              gap: 32,
            }}
          >
            <div>
              <div
                style={{
                  fontFamily: FONTS.sans,
                  fontSize: 34,
                  fontWeight: 600,
                  letterSpacing: "-0.03em",
                  color: COLORS.textPrimary,
                }}
              >
                Settlement Receipt
              </div>
              <div
                style={{
                  marginTop: 8,
                  fontFamily: FONTS.mono,
                  fontSize: 14,
                  color: COLORS.textMeta,
                  ...TABULAR_NUMS,
                }}
              >
                <span style={{ color: COLORS.emerald, fontWeight: 600 }}>SETTLED</span>
                <span>
                  {" "}
                  · Block {evidence.onChain.blockNumber.toLocaleString()} · EIP-3009
                  receiveWithAuthorization
                </span>
              </div>
            </div>

            <div style={{ display: "flex", gap: 40, flexShrink: 0 }}>
              {[
                { label: "NETWORK", value: "Base Sepolia (84532)" },
                { label: "CONTRACT", value: `PaymentSplitter ${evidence.onChain.paymentSplitterShort}` },
                { label: "CANARY TX", value: evidence.onChain.canaryTxShort },
              ].map((meta) => (
                <div key={meta.label}>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 11,
                      fontWeight: 500,
                      letterSpacing: "0.1em",
                      color: COLORS.textMeta,
                      marginBottom: 6,
                    }}
                  >
                    {meta.label}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 14,
                      fontWeight: 500,
                      color: COLORS.textPrimary,
                      ...TABULAR_NUMS,
                    }}
                  >
                    {meta.value}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Flat 2-Color Split Proportion Bar */}
          <div
            style={{
              padding: "28px 44px",
              borderBottom: `1px solid ${COLORS.borderHairline}`,
            }}
          >
            <div
              style={{
                height: 12,
                width: "100%",
                backgroundColor: COLORS.borderSubtle,
                borderRadius: 2,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${98.5 * barProg}%`,
                  backgroundColor: COLORS.accent,
                }}
              />
              {barProg > 0.05 && (
                <div style={{ width: 2, height: "100%", backgroundColor: COLORS.surface }} />
              )}
              <div
                style={{
                  height: "100%",
                  width: `${1.5 * barProg}%`,
                  backgroundColor: COLORS.textDim,
                }}
              />
            </div>

            <div
              style={{
                marginTop: 14,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                fontFamily: FONTS.mono,
                fontSize: 13,
                color: COLORS.textSecondary,
                ...TABULAR_NUMS,
              }}
            >
              <div style={{ display: "flex", gap: 28, alignItems: "center" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <span
                    style={{
                      width: 10,
                      height: 10,
                      backgroundColor: COLORS.accent,
                      display: "inline-block",
                    }}
                  />
                  Provider 98.5%
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <span
                    style={{
                      width: 10,
                      height: 10,
                      backgroundColor: COLORS.textDim,
                      display: "inline-block",
                    }}
                  />
                  Treasury 1.5%
                </span>
              </div>
              <span style={{ color: COLORS.textMeta }}>
                feeBps: {evidence.onChain.feeBps} · Stateless Zero Custody
              </span>
            </div>
          </div>

          {/* Precision Accounting Table */}
          <div style={{ padding: "8px 44px 16px" }}>
            {/* Table Head */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1.6fr 1.3fr 1fr 1.2fr 0.7fr",
                padding: "16px 0",
                borderBottom: `1px solid ${COLORS.border}`,
                fontFamily: FONTS.mono,
                fontSize: 11,
                fontWeight: 500,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: COLORS.textMeta,
              }}
            >
              <span>Line Item</span>
              <span>Account</span>
              <span>Allocation</span>
              <span style={{ textAlign: "right" }}>Amount (µUSDC)</span>
              <span style={{ textAlign: "right" }}>USD</span>
            </div>

            {/* Table Rows */}
            {LEDGER_ROWS.map((row, i) => {
              const rowStart = 30 + i * 16;
              const rowProg = interpolate(frame, [rowStart, rowStart + 14], [0, 1], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
                easing: MOTION.easeExpoOut,
              });
              const rowY = interpolate(rowProg, [0, 1], [6, 0]);
              return (
                <div
                  key={row.item}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1.6fr 1.3fr 1fr 1.2fr 0.7fr",
                    padding: "22px 0",
                    borderBottom:
                      i === LEDGER_ROWS.length - 1
                        ? "none"
                        : `1px solid ${COLORS.borderHairline}`,
                    alignItems: "center",
                    opacity: rowProg,
                    transform: `translateY(${rowY}px)`,
                    ...TABULAR_NUMS,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontSize: 20,
                      fontWeight: 500,
                      color: COLORS.textPrimary,
                    }}
                  >
                    {row.item}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 15,
                      color: COLORS.textMeta,
                    }}
                  >
                    {row.account}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 15,
                      color: COLORS.textSecondary,
                    }}
                  >
                    {row.allocation}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 20,
                      fontWeight: 600,
                      color: row.amountColor,
                      textAlign: "right",
                    }}
                  >
                    {row.amount}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 16,
                      color: COLORS.textSecondary,
                      textAlign: "right",
                    }}
                  >
                    {row.usd}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Conservation Footer */}
          <div
            style={{
              borderTop: `1px solid ${COLORS.border}`,
              padding: "20px 44px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontFamily: FONTS.mono,
              fontSize: 13,
              color: COLORS.textMeta,
              ...TABULAR_NUMS,
            }}
          >
            <span>CONSERVATION: 98,500 + 1,500 = 100,000 µUSDC</span>
            <span>CIRCLE USDC {evidence.onChain.circleUsdcShort} · VERIFIED CONTRACT</span>
          </div>
        </div>
      </div>
    </LayoutFrame>
  );
};
