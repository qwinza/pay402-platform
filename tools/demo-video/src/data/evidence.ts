import rawEvidence from "./evidence.json";

export interface CaptureRecord {
  key: string;
  label: string;
  url: string;
  ok: boolean;
  fallback: boolean;
  reason: string | null;
  assetPath: string | null;
  title: string | null;
}

export interface EvidenceData {
  generatedAt: string;
  release: {
    name: string;
    version: string;
    repo: string;
    repoShort: string;
    releaseUrl: string;
    actionsUrl: string;
    pypiUrl: string;
    pypiInstall: string;
    npmUrl: string;
    npmInstall: string;
    license: string;
  };
  onChain: {
    network: string;
    networkSlug: string;
    chainId: number;
    paymentSplitter: string;
    paymentSplitterShort: string;
    paymentSplitterVerified: boolean;
    maxFeeBps: number;
    circleUsdc: string;
    circleUsdcShort: string;
    canaryTxHash: string;
    canaryTxShort: string;
    blockNumber: number;
    payerAddress: string;
    payerShort: string;
    providerAddress: string;
    providerShort: string;
    treasuryAddress: string;
    treasuryShort: string;
    amountUsd: string;
    amountMicroUsdc: number;
    feeBps: number;
    payerDeltaMicro: number;
    providerDeltaMicro: number;
    providerPct: string;
    treasuryDeltaMicro: number;
    treasuryPct: string;
    splitterResidualMicro: number;
  };
  metrics: {
    proxyOverheadP95Ms: string;
    k6Requests: string;
    k6RequestsExact: string;
    k6Rps: string;
    unexpected5xxPct: string;
    challengeP95Ms: string;
    replayStorm: string;
    replayStormDetail: string;
    toctouStorm: string;
    toctouStormDetail: string;
    slither: string;
    slitherShort: string;
    foundryTests: number;
    foundryDetail: string;
    rustTests: number;
    proptestCases: string;
    sdkTestsTotal: number;
    sdkTestsPython: number;
    sdkTestsTs: number;
    distrolessUid: string;
    trivyCves: string;
  };
  protocol: {
    version: string;
    headers: {
      paymentRequired: string;
      payment: string;
      paymentResponse: string;
      agentPolicyKey: string;
      dailyRemaining: string;
    };
    sampleChallenge: {
      protocolVersion: string;
      chainId: number;
      network: string;
      asset: string;
      payTo: string;
      amountMicroUsdc: number;
      feeMicroUsdc: number;
      feeBps: number;
      eip712Name: string;
      eip712Version: string;
    };
    samplePaymentResponse: {
      status: string;
      network: string;
      amountMicroUsdc: number;
      feeMicroUsdc: number;
    };
    firewallErrorCode: string;
    killSwitchReason: string;
    localErrorClass: string;
    localErrorReason: string;
    localLoopReason: string;
  };
  captures: Record<string, CaptureRecord>;
}

export const evidence = rawEvidence as EvidenceData;

export function getCapture(key: string): CaptureRecord | undefined {
  return evidence.captures[key];
}

