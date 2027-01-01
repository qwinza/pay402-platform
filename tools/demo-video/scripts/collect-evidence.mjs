#!/usr/bin/env node
/**
 * Evidence Collector for Pay402 v0.1.0-beta.2 90s Demo Video Pipeline.
 *
 * - Captures 1920x1080 screenshots of 6 public web pages using playwright-core
 *   against local Google Chrome (single standard visit per URL, zero bypasses).
 * - Detects Cloudflare/anti-bot challenges or HTTP errors; on failure deletes
 *   the screenshot and marks `fallback: true` so Remotion renders verified cards.
 * - Writes authentic pay402-v1 protocol schemas & verified v0.1.0-beta.2 facts
 *   to `src/data/evidence.json` (zero secrets, zero raw keys/signatures).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ASSETS_DIR = path.join(ROOT, "public", "assets");
const DATA_DIR = path.join(ROOT, "src", "data");
const EVIDENCE_PATH = path.join(DATA_DIR, "evidence.json");

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const TARGETS = [
  {
    key: "github-release",
    label: "GitHub Release v0.1.0-beta.2",
    url: "https://github.com/qwinza/pay402-platform/releases/tag/v0.1.0-beta.2",
    expectedPattern: /v0\.1\.0-beta\.2|pay402-platform/i,
  },
  {
    key: "github-actions",
    label: "GitHub Actions CI",
    url: "https://github.com/qwinza/pay402-platform/actions",
    expectedPattern: /Pay402|Workflow|Actions/i,
  },
  {
    key: "pypi",
    label: "PyPI pay402-agent 0.1.0b2",
    url: "https://pypi.org/project/pay402-agent/0.1.0b2/",
    expectedPattern: /pay402-agent/i,
  },
  {
    key: "npm",
    label: "npm @pay402-agent/sdk",
    url: "https://www.npmjs.com/package/@pay402-agent/sdk",
    expectedPattern: /@pay402-agent\/sdk/i,
  },
  {
    key: "basescan-contract",
    label: "BaseScan Verified PaymentSplitter",
    url: "https://sepolia.basescan.org/address/0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B#code",
    expectedPattern: /0x6d2Ba90D|PaymentSplitter/i,
  },
  {
    key: "basescan-tx",
    label: "BaseScan Canary Tx ($0.10)",
    url: "https://sepolia.basescan.org/tx/0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498",
    expectedPattern: /0x3e2f062a/i,
  },
];

const BOT_OR_ERROR_PATTERN =
  /just a moment|checking your browser|attention required|verify you are human|cloudflare|cf-browser-verification|enable javascript and cookies|access denied|403 forbidden|404 not found|page not found|ray id|security check|captcha/i;

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function buildVerifiedData() {
  return {
    release: {
      name: "Pay402",
      version: "v0.1.0-beta.2",
      repo: "https://github.com/qwinza/pay402-platform",
      repoShort: "github.com/qwinza/pay402-platform",
      releaseUrl: "https://github.com/qwinza/pay402-platform/releases/tag/v0.1.0-beta.2",
      actionsUrl: "https://github.com/qwinza/pay402-platform/actions",
      pypiUrl: "https://pypi.org/project/pay402-agent/0.1.0b2/",
      pypiInstall: 'pip install "pay402-agent==0.1.0b2"',
      npmUrl: "https://www.npmjs.com/package/@pay402-agent/sdk",
      npmInstall: "npm install @pay402-agent/sdk",
      license: "MIT",
    },
    onChain: {
      network: "Base Sepolia",
      networkSlug: "base-sepolia",
      chainId: 84532,
      paymentSplitter: "0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B",
      paymentSplitterShort: "0x6d2Ba90D...B316B9B",
      paymentSplitterVerified: true,
      maxFeeBps: 500,
      circleUsdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      circleUsdcShort: "0x036CbD53...18f3dCF7e",
      canaryTxHash: "0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498",
      canaryTxShort: "0x3e2f062a...3498",
      blockNumber: 79419112,
      payerAddress: "0xf1f4aEb1a9AbE1AF621E930b378b2Bf14b601842",
      payerShort: "0xf1f4aE...1842",
      providerAddress: "0x5e5726F3be5D816796b9DEC08AF2D85b267E880d",
      providerShort: "0x5e5726...880d",
      treasuryAddress: "0x4A0b82dDcdbd30cDfE249e907669C7421a21B7Dc",
      treasuryShort: "0x4A0b82...B7Dc",
      amountUsd: "$0.10",
      amountMicroUsdc: 100000,
      feeBps: 150,
      payerDeltaMicro: -100000,
      providerDeltaMicro: 98500,
      providerPct: "98.5%",
      treasuryDeltaMicro: 1500,
      treasuryPct: "1.5%",
      splitterResidualMicro: 0,
    },
    metrics: {
      proxyOverheadP95Ms: "2.15 ms",
      k6Requests: "107,000",
      k6RequestsExact: "107,028",
      k6Rps: "2,097 RPS",
      unexpected5xxPct: "0.00%",
      challengeP95Ms: "12.98 ms",
      replayStorm: "99 / 100",
      replayStormDetail: "Replay Blocked · 1 settled, 99 rejected (409)",
      toctouStorm: "95 / 100",
      toctouStormDetail: "TOCTOU Blocked · 5 settled, 95 rejected (403)",
      slither: "0 High / 0 Medium / 0 Low",
      slitherShort: "0H / 0M / 0L",
      foundryTests: 31,
      foundryDetail: "1,000 fuzz + 8,192 invariant calls",
      rustTests: 62,
      proptestCases: "12,500",
      sdkTestsTotal: 33,
      sdkTestsPython: 21,
      sdkTestsTs: 12,
      distrolessUid: "65532",
      trivyCves: "0 HIGH/CRITICAL",
    },
    protocol: {
      version: "pay402-v1",
      headers: {
        paymentRequired: "X-PAYMENT-REQUIRED",
        payment: "X-PAYMENT",
        paymentResponse: "X-PAYMENT-RESPONSE",
        agentPolicyKey: "X-AGENT-POLICY-KEY",
        dailyRemaining: "X-FIREWALL-DAILY-REMAINING",
      },
      sampleChallenge: {
        protocolVersion: "pay402-v1",
        chainId: 84532,
        network: "base-sepolia",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B",
        amountMicroUsdc: 100000,
        feeMicroUsdc: 1500,
        feeBps: 150,
        eip712Name: "USDC",
        eip712Version: "2",
      },
      samplePaymentResponse: {
        status: "queued",
        network: "base-sepolia",
        amountMicroUsdc: 100000,
        feeMicroUsdc: 1500,
      },
      firewallErrorCode: "FIREWALL_POLICY_BLOCKED",
      killSwitchReason: "KILL_SWITCH_ACTIVE",
      localErrorClass: "LocalFirewallError",
      localErrorReason: "MAX_PER_CALL_EXCEEDED",
      localLoopReason: "LOCAL_LOOP_DETECTED",
    },
  };
}

function makeFallbackRecord(target, reason) {
  const outPath = path.join(ASSETS_DIR, `${target.key}.png`);
  if (fs.existsSync(outPath)) {
    fs.unlinkSync(outPath);
  }
  return {
    key: target.key,
    label: target.label,
    url: target.url,
    ok: false,
    fallback: true,
    reason,
    assetPath: null,
    title: null,
  };
}

async function captureTarget(context, target) {
  const outPath = path.join(ASSETS_DIR, `${target.key}.png`);
  let page;
  try {
    page = await context.newPage();
    page.setDefaultTimeout(20000);

    const response = await page.goto(target.url, {
      waitUntil: "domcontentloaded",
      timeout: 22000,
    });

    const status = response ? response.status() : 0;
    if (!response || status >= 400) {
      return makeFallbackRecord(target, `HTTP status ${status}`);
    }

    // Brief settle for client-rendered fonts/badges; does NOT wait out bot challenges.
    await page.waitForTimeout(2200);

    const meta = await page.evaluate(() => ({
      title: document.title || "",
      text: (document.body?.innerText || "").slice(0, 6000),
      textLen: (document.body?.innerText || "").trim().length,
    }));

    const combined = `${meta.title}\n${meta.text}`;
    if (BOT_OR_ERROR_PATTERN.test(combined)) {
      const match = combined.match(BOT_OR_ERROR_PATTERN)?.[0] || "bot-check";
      return makeFallbackRecord(target, `Blocked/challenge detected: "${match}"`);
    }

    if (meta.textLen < 200) {
      return makeFallbackRecord(target, `Insufficient page content (${meta.textLen} chars)`);
    }

    if (!target.expectedPattern.test(combined)) {
      return makeFallbackRecord(target, "Expected release/identifier text missing");
    }

    await page.screenshot({
      path: outPath,
      fullPage: false,
      type: "png",
    });

    return {
      key: target.key,
      label: target.label,
      url: target.url,
      ok: true,
      fallback: false,
      reason: null,
      assetPath: `assets/${target.key}.png`,
      title: meta.title,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return makeFallbackRecord(target, `Capture error: ${message}`);
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

async function main() {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const captures = {};
  let browser;

  try {
    const { chromium } = await import("playwright-core");
    const executablePath = findChrome();
    console.log(`[collect] Chrome executable: ${executablePath ?? "playwright-default"}`);

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });

    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      colorScheme: "dark",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    });

    for (const target of TARGETS) {
      process.stdout.write(`[collect] ${target.key} -> ${target.url} ... `);
      const result = await captureTarget(context, target);
      captures[target.key] = result;
      console.log(result.ok ? "LIVE OK" : `FALLBACK (${result.reason})`);
    }

    await context.close();
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    console.warn(`[collect] Playwright unavailable (${message}); using verified fallback cards.`);
    for (const target of TARGETS) {
      if (!captures[target.key]) {
        captures[target.key] = makeFallbackRecord(target, `Playwright unavailable: ${message}`);
      }
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  const evidence = {
    generatedAt: new Date().toISOString(),
    ...buildVerifiedData(),
    captures,
  };

  fs.writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, "utf-8");

  console.log("\n=== Evidence Collector Summary ===");
  for (const target of TARGETS) {
    const c = captures[target.key];
    const mode = c.ok ? "LIVE SCREENSHOT" : "VERIFIED CARD";
    console.log(`- ${target.key.padEnd(18)} | ${mode.padEnd(15)} | ${c.reason ?? c.assetPath}`);
  }
  console.log(`\nWrote ${path.relative(ROOT, EVIDENCE_PATH)}`);
}

main().catch((err) => {
  console.error("[collect] Fatal error:", err);
  process.exit(1);
});

