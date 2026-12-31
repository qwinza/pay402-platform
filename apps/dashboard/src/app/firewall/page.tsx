"use client";

import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";

interface PolicyItem {
  id: string;
  name: string;
  agent_wallet: string;
  max_per_call_usd: string;
  daily_limit_usd: string;
  daily_spent_usd: string;
  daily_remaining_usd: string;
  daily_utilization_pct: number;
  max_rpm: number;
  loop_threshold_10s: number;
  allowed_route_slugs: string[];
  is_frozen: boolean;
  redis_frozen: boolean;
  effective_frozen: boolean;
}

export default function FirewallPage() {
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [utcDate, setUtcDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ policyName: string; key: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Create policy form state
  const [name, setName] = useState("");
  const [agentWallet, setAgentWallet] = useState("");
  const [maxPerCallUsd, setMaxPerCallUsd] = useState("1.00");
  const [dailyLimitUsd, setDailyLimitUsd] = useState("10.00");
  const [maxRpm, setMaxRpm] = useState("60");
  const [loopThreshold, setLoopThreshold] = useState("5");
  const [allowedSlugs, setAllowedSlugs] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadPolicies = useCallback(async () => {
    const res = await fetch("/api/policies", { credentials: "same-origin" });
    if (res.ok) {
      const data = (await res.json()) as { utc_date: string; policies: PolicyItem[] };
      setPolicies(data.policies);
      setUtcDate(data.utc_date);
    }
  }, []);

  useEffect(() => {
    void loadPolicies();
  }, [loadPolicies]);

  async function handleCreatePolicy(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const slugs = allowedSlugs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetch("/api/policies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          name: name.trim(),
          agent_wallet: agentWallet.trim(),
          max_per_call_usd: maxPerCallUsd.trim(),
          daily_limit_usd: dailyLimitUsd.trim(),
          max_rpm: Number.parseInt(maxRpm, 10),
          loop_threshold_10s: Number.parseInt(loopThreshold, 10),
          allowed_route_slugs: slugs,
        }),
      });
      const data = (await res.json()) as {
        message?: string;
        policy?: PolicyItem;
        policy_api_key?: string;
      };
      if (!res.ok) {
        setError(data.message || "Failed to create policy.");
        return;
      }
      if (data.policy && data.policy_api_key) {
        setRevealedKey({ policyName: data.policy.name, key: data.policy_api_key });
        setCopiedKey(false);
      }
      setName("");
      setAgentWallet("");
      setAllowedSlugs("");
      await loadPolicies();
    } finally {
      setCreating(false);
    }
  }

  async function handleToggleFreeze(policy: PolicyItem) {
    setError(null);
    setBusyId(policy.id);
    try {
      const res = await fetch(`/api/policies/${policy.id}/freeze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ frozen: !policy.effective_frozen }),
      });
      const data = (await res.json()) as { message?: string };
      if (!res.ok) {
        setError(data.message || "Failed to toggle kill-switch.");
        return;
      }
      await loadPolicies();
    } finally {
      setBusyId(null);
    }
  }

  async function handleRotateKey(policy: PolicyItem) {
    setError(null);
    setBusyId(policy.id);
    try {
      const res = await fetch(`/api/policies/${policy.id}/rotate-key`, {
        method: "POST",
        credentials: "same-origin",
      });
      const data = (await res.json()) as {
        message?: string;
        policy?: PolicyItem;
        policy_api_key?: string;
      };
      if (!res.ok) {
        setError(data.message || "Failed to rotate policy key.");
        return;
      }
      if (data.policy_api_key) {
        setRevealedKey({ policyName: `${policy.name} (rotated)`, key: data.policy_api_key });
        setCopiedKey(false);
      }
      await loadPolicies();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <AppShell
      title="Agent Wallet Firewall"
      subtitle={`Create spending policies, monitor live Redis spend (${utcDate || "UTC"}), and trigger instant kill-switches.`}
    >
      {error && (
        <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {error}
        </div>
      )}

      {/* One-time Key Reveal Modal */}
      {revealedKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl border border-amber-500/40 bg-[#0d1322] p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-white">One-Time Policy API Key</h3>
            <p className="mt-2 text-xs text-amber-300">
              Copy this key now for <strong>{revealedKey.policyName}</strong>. For security, Pay402
              stores only its SHA-256 hash and will never display this key again.
            </p>
            <div className="mt-4 rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs break-all text-emerald-300">
              {revealedKey.key}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(revealedKey.key);
                  setCopiedKey(true);
                }}
                className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
              >
                {copiedKey ? "Copied!" : "Copy Key"}
              </button>
              <button
                type="button"
                onClick={() => setRevealedKey(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
              >
                I Have Saved It
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Policy Form */}
      <section className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
        <h2 className="text-sm font-semibold text-white">New Agent Policy</h2>
        <form onSubmit={handleCreatePolicy} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs text-slate-400">Policy Name</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="research-agent-prod"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white outline-none focus:border-emerald-500"
            />
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1 block text-xs text-slate-400">Bound Agent Wallet (EVM)</label>
            <input
              type="text"
              required
              value={agentWallet}
              onChange={(e) => setAgentWallet(e.target.value)}
              placeholder="0x..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">Max Per Call (USDC)</label>
            <input
              type="text"
              required
              value={maxPerCallUsd}
              onChange={(e) => setMaxPerCallUsd(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-slate-400">Daily Limit (USDC)</label>
            <input
              type="text"
              required
              value={dailyLimitUsd}
              onChange={(e) => setDailyLimitUsd(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Max RPM</label>
              <input
                type="number"
                min={1}
                required
                value={maxRpm}
                onChange={(e) => setMaxRpm(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Loop / 10s</label>
              <input
                type="number"
                min={1}
                required
                value={loopThreshold}
                onChange={(e) => setLoopThreshold(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1 block text-xs text-slate-400">
              Allowed Route Slugs (comma-separated; empty = allow all)
            </label>
            <input
              type="text"
              value={allowedSlugs}
              onChange={(e) => setAllowedSlugs(e.target.value)}
              placeholder="weather-mcp, market-data"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
            />
          </div>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={creating}
              className="w-full rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {creating ? "Creating..." : "Create Policy & Reveal Key"}
            </button>
          </div>
        </form>
      </section>

      {/* Policy Cards */}
      <div className="mt-8 grid grid-cols-1 gap-4 lg:grid-cols-2">
        {policies.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-[#0d1322] p-8 text-center text-sm text-slate-500 lg:col-span-2">
            No agent policies created yet.
          </div>
        ) : (
          policies.map((policy) => (
            <div
              key={policy.id}
              className={`rounded-xl border p-5 ${
                policy.effective_frozen
                  ? "border-rose-500/45 bg-rose-950/15"
                  : "border-slate-800 bg-[#0d1322]"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-semibold text-white">{policy.name}</h3>
                    <StatusBadge status={policy.effective_frozen ? "frozen" : "active"} />
                  </div>
                  <div className="mt-1 font-mono text-xs text-slate-400">{policy.agent_wallet}</div>
                </div>
                <button
                  type="button"
                  disabled={busyId === policy.id}
                  onClick={() => void handleToggleFreeze(policy)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50 ${
                    policy.effective_frozen
                      ? "bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                      : "bg-rose-600 text-white hover:bg-rose-500"
                  }`}
                >
                  {policy.effective_frozen ? "Unfreeze Policy" : "Instant Kill-Switch"}
                </button>
              </div>

              <div className="mt-4">
                <div className="mb-1 flex justify-between text-xs tabular-nums">
                  <span className="text-slate-400">Daily Spend (live Redis)</span>
                  <span className="font-mono text-slate-200">
                    ${policy.daily_spent_usd} / ${policy.daily_limit_usd} ({policy.daily_utilization_pct}%)
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full transition-all ${
                      policy.daily_utilization_pct >= 90
                        ? "bg-rose-500"
                        : policy.daily_utilization_pct >= 70
                          ? "bg-amber-400"
                          : "bg-emerald-500"
                    }`}
                    style={{ width: `${policy.daily_utilization_pct}%` }}
                  />
                </div>
              </div>

              <div className="mt-4 grid grid-cols-3 gap-2 text-xs">
                <div className="rounded-lg bg-slate-900/70 p-2">
                  <div className="text-slate-500">Max / Call</div>
                  <div className="mt-0.5 font-mono text-slate-200 tabular-nums">
                    ${policy.max_per_call_usd}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-900/70 p-2">
                  <div className="text-slate-500">Rate Limit</div>
                  <div className="mt-0.5 font-mono text-slate-200">{policy.max_rpm} RPM</div>
                </div>
                <div className="rounded-lg bg-slate-900/70 p-2">
                  <div className="text-slate-500">Loop Breaker</div>
                  <div className="mt-0.5 font-mono text-slate-200">
                    {policy.loop_threshold_10s} / 10s
                  </div>
                </div>
              </div>

              <div className="mt-4 flex items-center justify-between border-t border-slate-800/80 pt-3 text-xs">
                <div className="text-slate-400">
                  Routes:{" "}
                  <span className="font-mono text-slate-300">
                    {policy.allowed_route_slugs.length > 0
                      ? policy.allowed_route_slugs.join(", ")
                      : "All routes"}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busyId === policy.id}
                  onClick={() => void handleRotateKey(policy)}
                  className="rounded border border-slate-700 px-2.5 py-1 font-medium text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50"
                >
                  Rotate Key
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </AppShell>
  );
}

