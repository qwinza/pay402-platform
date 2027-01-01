import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { TerminalLine, TerminalWindow } from "../components/TerminalWindow";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, LAYOUT, MOTION, SCENES, TABULAR_NUMS } from "../theme";

export const Scene2Flow: React.FC = () => {
  const frame = useCurrentFrame();

  // Active pane switches smoothly as control moves between client SDK and proxy
  const clientActive = frame < 40 || (frame >= 110 && frame < 365);
  const proxyActive = !clientActive;

  const clientLines: TerminalLine[] = [
    {
      atFrame: 12,
      segments: [
        { text: "await client.call_mcp_tool(", color: COLORS.textSubtitle },
        { text: '"weather_lookup"', color: COLORS.textPrimary, weight: 500 },
        { text: ")", color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 26,
      indent: 1,
      text: 'url="https://gw.pay402.dev/mcp/weather"',
      color: COLORS.textMeta,
    },
    {
      atFrame: 112,
      segments: [
        { text: "← HTTP " },
        { text: "402", highlight: "amber" },
        { text: " Payment Required", color: COLORS.textPrimary, weight: 500 },
      ],
    },
    {
      atFrame: 132,
      indent: 1,
      text: `${evidence.protocol.headers.paymentRequired}: base64(pay402-v1)`,
      color: COLORS.textMeta,
    },
    {
      atFrame: 152,
      indent: 1,
      text: "chainId=84532  amount=100,000 µUSDC ($0.10)  feeBps=150",
      color: COLORS.textMeta,
    },
    {
      atFrame: 172,
      indent: 1,
      text: `payTo=${evidence.onChain.paymentSplitterShort}`,
      color: COLORS.textMeta,
    },
    {
      atFrame: 205,
      text: "LocalWalletFirewall: domain, asset, nonce verified",
      color: COLORS.textSecondary,
    },
    {
      atFrame: 228,
      indent: 1,
      text: "budget check: 100,000 <= 1,000,000 µUSDC",
      color: COLORS.textMeta,
    },
    {
      atFrame: 255,
      segments: [
        { text: "sign " },
        { text: "EIP-3009", highlight: "accent" },
        { text: " receiveWithAuthorization (off-chain)", color: COLORS.textPrimary },
      ],
    },
    {
      atFrame: 278,
      indent: 1,
      text: 'signature: "[REDACTED]"  (0 gas paid by agent)',
      color: COLORS.textMeta,
    },
    {
      atFrame: 342,
      text: `→ Retry POST + ${evidence.protocol.headers.payment}`,
      color: COLORS.textSubtitle,
    },
    {
      atFrame: 445,
      segments: [
        { text: "← HTTP " },
        { text: "200 OK", highlight: "emerald" },
        { text: "  weather_lookup delivered", color: COLORS.textPrimary },
      ],
    },
    {
      atFrame: 472,
      indent: 1,
      text: `${evidence.protocol.headers.dailyRemaining}: 9,900,000 µUSDC`,
      color: COLORS.textSecondary,
    },
    {
      atFrame: 500,
      indent: 1,
      text: `tx_hash: ${evidence.onChain.canaryTxShort}`,
      color: COLORS.textMeta,
    },
  ];

  const proxyLines: TerminalLine[] = [
    {
      atFrame: 42,
      text: "POST /mcp/weather  req_315a27ca  tool=weather_lookup",
      color: COLORS.textSubtitle,
    },
    {
      atFrame: 62,
      indent: 1,
      text: "route_cache HIT (2s TTL)  ssrf_guard ok",
      color: COLORS.textMeta,
    },
    {
      atFrame: 88,
      segments: [
        { text: "no X-PAYMENT header → issue " },
        { text: "402", highlight: "amber" },
        { text: " challenge", color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 108,
      indent: 1,
      text: 'eip712Name="USDC"  version="2"  feeMicroUsdc=1500',
      color: COLORS.textMeta,
    },
    {
      atFrame: 368,
      text: `recv ${evidence.protocol.headers.payment} + ${evidence.protocol.headers.agentPolicyKey}`,
      color: COLORS.textSubtitle,
    },
    {
      atFrame: 392,
      indent: 1,
      segments: [
        { text: "verify " },
        { text: "EIP-3009", highlight: "accent" },
        { text: " low-s signature · bound nonce unique", color: COLORS.textSecondary },
      ],
    },
    {
      atFrame: 414,
      indent: 1,
      text: "redis lua reserve_and_check → ALLOWED (0.6 ms)",
      color: COLORS.textSecondary,
    },
    {
      atFrame: 432,
      indent: 1,
      text: "strip X-PAYMENT & X-AGENT-POLICY-KEY → forward",
      color: COLORS.textMeta,
    },
    {
      atFrame: 454,
      segments: [
        { text: "upstream " },
        { text: "200 OK", highlight: "emerald" },
        { text: " → XADD stream:settlements", color: COLORS.textSubtitle },
      ],
    },
    {
      atFrame: 480,
      indent: 1,
      text: 'X-PAYMENT-RESPONSE: {"status":"queued","fee":1500}',
      color: COLORS.textMeta,
    },
    {
      atFrame: 525,
      segments: [
        { text: "settler: PaymentSplitter.settle() " },
        { text: "SETTLED", highlight: "emerald" },
      ],
    },
    {
      atFrame: 552,
      indent: 1,
      text: `block=${evidence.onChain.blockNumber.toLocaleString()}  residual=0 µUSDC`,
      color: COLORS.textMeta,
    },
  ];

  const metricsOpacity = interpolate(frame, [10, 32], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: MOTION.easeExpoOut,
  });

  const stripMetrics = [
    { value: evidence.metrics.proxyOverheadP95Ms, label: "p95 proxy overhead" },
    { value: evidence.metrics.k6Requests, label: "k6 requests" },
    { value: evidence.metrics.unexpected5xxPct, label: "5xx errors" },
  ];

  return (
    <LayoutFrame
      chapter="02 — PROTOCOL TRACE"
      globalFrameOffset={SCENES.s2Start}
      caption="Auto-negotiates HTTP 402 with stateless EIP-3009 USDC signing. 2.15 ms p95 overhead."
    >
      {/* Unified 2-column editorial terminal with 1px hairline center divider */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "1fr 1px 1fr",
          backgroundColor: COLORS.surface,
          border: `1px solid ${COLORS.border}`,
          borderRadius: LAYOUT.radius,
          overflow: "hidden",
        }}
      >
        <TerminalWindow
          embedded
          title="sdk / pay402-agent"
          meta="python · zero gas"
          active={clientActive}
          lines={clientLines}
          fontSize={16}
          lineGap={13}
        />
        <div style={{ backgroundColor: COLORS.border }} />
        <TerminalWindow
          embedded
          title="edge / pay402-proxy"
          meta="rust · zero key"
          active={proxyActive}
          lines={proxyLines}
          fontSize={16}
          lineGap={13}
        />
      </div>

      {/* Single-row typographic metric strip — zero boxes, 1px vertical dividers */}
      <div
        style={{
          marginTop: 28,
          borderTop: `1px solid ${COLORS.border}`,
          paddingTop: 22,
          paddingBottom: 6,
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          opacity: metricsOpacity,
          flexShrink: 0,
        }}
      >
        {stripMetrics.map((m, idx) => (
          <div
            key={m.label}
            style={{
              paddingLeft: idx === 0 ? 0 : 32,
              paddingRight: 24,
              borderLeft: idx === 0 ? "none" : `1px solid ${COLORS.border}`,
              display: "flex",
              alignItems: "baseline",
              gap: 16,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 34,
                fontWeight: 600,
                letterSpacing: "-0.025em",
                color: COLORS.textPrimary,
                ...TABULAR_NUMS,
              }}
            >
              {m.value}
            </span>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontSize: 16,
                fontWeight: 400,
                color: COLORS.textMeta,
              }}
            >
              {m.label}
            </span>
          </div>
        ))}
      </div>
    </LayoutFrame>
  );
};
