import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { LayoutFrame } from "../components/LayoutFrame";
import { TerminalLine, TerminalWindow } from "../components/TerminalWindow";
import { evidence } from "../data/evidence";
import { COLORS, FONTS, SCENES } from "../theme";

export const Scene2Flow: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const phase = frame < 190 ? 1 : frame < 370 ? 2 : 3;

  const badgePop = spring({
    frame: Math.max(0, frame - 420),
    fps,
    config: { damping: 14, stiffness: 130 },
  });

  const clientLines: TerminalLine[] = [
    {
      atFrame: 12,
      text: "resp = await client.call_mcp_tool(",
      color: "#E2E8F0",
      badge: { text: "PY SDK", bg: "#0284C722", fg: "#38BDF8" },
    },
    { atFrame: 22, text: '  "https://gw.pay402.dev/mcp/weather",', indent: 1, color: "#93C5FD" },
    {
      atFrame: 32,
      text: '  "weather_lookup", {"city": "Jakarta"})',
      indent: 1,
      color: "#93C5FD",
    },
    {
      atFrame: 95,
      text: "HTTP 402 Payment Required",
      color: COLORS.amberLight,
      bold: true,
      badge: { text: "402", bg: COLORS.amberSoft, fg: COLORS.amberLight },
    },
    {
      atFrame: 115,
      text: `${evidence.protocol.headers.paymentRequired}: base64(pay402-v1)`,
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 135,
      text: `chainId: 84532 | amountMicroUsdc: 100000 ($0.10)`,
      indent: 1,
      color: COLORS.amberLight,
    },
    {
      atFrame: 155,
      text: `payTo: ${evidence.onChain.paymentSplitterShort} | feeBps: 150`,
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 205,
      text: "LocalWalletFirewall: domain, asset, nonce OK",
      color: "#38BDF8",
      bold: true,
      badge: { text: "CHECK", bg: "#0052FF22", fg: "#60A5FA" },
    },
    {
      atFrame: 235,
      text: "budget: 100,000 <= 1,000,000 micro-USDC OK",
      indent: 1,
      color: COLORS.emeraldLight,
    },
    {
      atFrame: 265,
      text: "EIP-3009 receiveWithAuthorization (off-chain)",
      color: "#C4B5FD",
      bold: true,
      badge: { text: "SIGN", bg: "#7C3AED28", fg: "#C4B5FD" },
    },
    {
      atFrame: 290,
      text: 'signature: "[REDACTED]" (0 gas paid by agent)',
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 390,
      text: `Retry POST + ${evidence.protocol.headers.payment}`,
      color: COLORS.text,
      badge: { text: "RETRY", bg: COLORS.baseBlueSoft, fg: COLORS.baseBlueLight },
    },
    {
      atFrame: 470,
      text: "HTTP 200 OK — weather_lookup delivered",
      color: COLORS.emeraldLight,
      bold: true,
      badge: { text: "200 OK", bg: COLORS.emeraldSoft, fg: COLORS.emeraldLight },
    },
    {
      atFrame: 505,
      text: `${evidence.protocol.headers.dailyRemaining}: 9900000`,
      indent: 1,
      color: COLORS.emeraldLight,
    },
    {
      atFrame: 540,
      text: `tx_hash: ${evidence.onChain.canaryTxShort}`,
      indent: 1,
      color: "#93C5FD",
    },
  ];

  const proxyLines: TerminalLine[] = [
    {
      atFrame: 45,
      text: "POST /mcp/weather  req_315a27ca  tool=weather_lookup",
      color: "#E2E8F0",
      badge: { text: "IN", bg: "#33415555", fg: "#CBD5E1" },
    },
    {
      atFrame: 65,
      text: "route_cache HIT (2s TTL) | ssrf_guard OK",
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 85,
      text: "no X-PAYMENT header -> issuing challenge",
      color: COLORS.amberLight,
      badge: { text: "402", bg: COLORS.amberSoft, fg: COLORS.amberLight },
    },
    {
      atFrame: 120,
      text: `eip712Name="USDC" version="2" feeMicroUsdc=1500`,
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 400,
      text: `Received ${evidence.protocol.headers.payment} + ${evidence.protocol.headers.agentPolicyKey}`,
      color: "#E2E8F0",
      badge: { text: "VERIFY", bg: COLORS.baseBlueSoft, fg: COLORS.baseBlueLight },
    },
    {
      atFrame: 420,
      text: "EIP-712 low-s valid | bound nonce unique",
      indent: 1,
      color: COLORS.emeraldLight,
    },
    {
      atFrame: 438,
      text: "Redis Lua reserve_and_check -> ALLOWED (0.6 ms)",
      indent: 1,
      color: COLORS.emeraldLight,
    },
    {
      atFrame: 455,
      text: "Stripped X-PAYMENT & X-AGENT-POLICY-KEY",
      indent: 1,
      color: COLORS.textMuted,
    },
    {
      atFrame: 478,
      text: "Upstream 200 OK -> XADD stream:settlements",
      color: COLORS.emeraldLight,
      bold: true,
      badge: { text: "QUEUED", bg: COLORS.emeraldSoft, fg: COLORS.emeraldLight },
    },
    {
      atFrame: 505,
      text: 'X-PAYMENT-RESPONSE: {"status":"queued","feeMicroUsdc":1500}',
      indent: 1,
      color: "#93C5FD",
    },
    {
      atFrame: 545,
      text: "pay402-settler: PaymentSplitter.settle() mined",
      color: COLORS.emeraldLight,
      bold: true,
      badge: { text: "SETTLED", bg: COLORS.emeraldSoft, fg: COLORS.emeraldLight },
    },
    {
      atFrame: 575,
      text: `block=${evidence.onChain.blockNumber}  residual=0 USDC`,
      indent: 1,
      color: COLORS.textMuted,
    },
  ];

  const steps = [
    { num: 1, label: "402 Challenge", active: phase === 1, done: phase > 1, color: COLORS.amber },
    { num: 2, label: "EIP-3009 Off-Chain Sign", active: phase === 2, done: phase > 2, color: "#A78BFA" },
    { num: 3, label: "200 OK & On-Chain Queue", active: phase === 3, done: false, color: COLORS.emerald },
  ];

  return (
    <LayoutFrame
      sceneTag="02 / 05"
      sceneLabel="Live HTTP 402 → EIP-3009 → 200 OK"
      accentColor={phase === 1 ? COLORS.amber : phase === 2 ? COLORS.baseBlue : COLORS.emerald}
      globalFrameOffset={SCENES.s2Start}
      caption="Auto-negotiates HTTP 402 with stateless EIP-3009 USDC signing. 2.15 ms p95 overhead."
    >
      {/* Top 3-Step Flow Indicator */}
      <div
        style={{
          display: "flex",
          gap: 16,
          marginBottom: 18,
          flexShrink: 0,
        }}
      >
        {steps.map((s) => (
          <div
            key={s.num}
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              gap: 14,
              padding: "14px 22px",
              borderRadius: 14,
              backgroundColor: s.active ? `${s.color}20` : COLORS.surface,
              border: `2px solid ${s.active ? s.color : s.done ? `${COLORS.emerald}66` : COLORS.border}`,
              boxShadow: s.active ? `0 0 24px ${s.color}30` : "none",
            }}
          >
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: "50%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontFamily: FONTS.mono,
                fontSize: 18,
                fontWeight: 800,
                backgroundColor: s.done ? COLORS.emerald : s.active ? s.color : "#1F2937",
                color: s.done || s.active ? "#0A0D14" : COLORS.textMuted,
              }}
            >
              {s.done ? "✓" : s.num}
            </div>
            <span
              style={{
                fontSize: 23,
                fontWeight: 700,
                color: s.active ? COLORS.text : s.done ? COLORS.emeraldLight : COLORS.textMuted,
              }}
            >
              {s.label}
            </span>
          </div>
        ))}
      </div>

      {/* Split-Screen Terminals */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 22,
        }}
      >
        <TerminalWindow
          title="pay402-agent (client)"
          subtitle="SDK • zero gas"
          accentColor="#38BDF8"
          lines={clientLines}
        />
        <TerminalWindow
          title="pay402-proxy (data plane)"
          subtitle="Rust • ZERO KEY"
          accentColor={COLORS.emerald}
          lines={proxyLines}
        />
      </div>

      {/* Latency Benchmark Strip */}
      <div
        style={{
          marginTop: 18,
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: 18,
          flexShrink: 0,
          transform: `translateY(${interpolate(badgePop, [0, 1], [16, 0])}px)`,
          opacity: frame < 180 ? 0.55 : interpolate(frame, [180, 210], [0.55, 1], { extrapolateRight: "clamp" }),
        }}
      >
        {[
          {
            label: "PROXY OVERHEAD (p95)",
            value: evidence.metrics.proxyOverheadP95Ms,
            sub: "Rust Axum + Redis Lua",
            accent: COLORS.emeraldLight,
          },
          {
            label: "k6 LOAD BENCHMARK",
            value: `${evidence.metrics.k6Requests} reqs`,
            sub: `${evidence.metrics.k6Rps} sustained`,
            accent: COLORS.baseBlueLight,
          },
          {
            label: "UNEXPECTED 5xx RATE",
            value: evidence.metrics.unexpected5xxPct,
            sub: "Fail-closed, zero panics",
            accent: COLORS.emeraldLight,
          },
        ].map((m) => (
          <div
            key={m.label}
            style={{
              backgroundColor: COLORS.surface,
              border: `1px solid ${m.accent}55`,
              borderRadius: 14,
              padding: "14px 24px",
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
                  letterSpacing: "0.05em",
                }}
              >
                {m.label}
              </div>
              <div style={{ fontSize: 18, color: COLORS.textMuted, marginTop: 2 }}>{m.sub}</div>
            </div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 36,
                fontWeight: 900,
                color: m.accent,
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

