"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";

interface OverviewData {
  kpis: {
    gross_volume_usd: string;
    provider_revenue_usd: string;
    platform_fee_usd: string;
    settled_count: number;
    blocked_count: number;
    active_routes: number;
    total_routes: number;
    active_policies: number;
    frozen_policies: number;
  };
  recent_ledger: Array<{
    id: string;
    route_slug: string | null;
    policy_name: string | null;
    amount_usd: string;
    latest_status: string;
    tx_hash: string | null;
    block_reason: string | null;
    created_at: string;
  }>;
}

export default function OverviewPage() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/overview", { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) {
          setError("Could not load overview metrics.");
          return;
        }
        setData((await res.json()) as OverviewData);
      })
      .catch(() => setError("Network error while loading overview."));
  }, []);

  const kpis = data?.kpis;

  return (
    <AppShell
      title="Overview"
      subtitle="Real-time settlement volume, provider revenue, and wallet firewall posture."
    >
      {error && (
        <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
          <div className="text-xs font-medium tracking-wide text-slate-400 uppercase">
            Gross Volume (USDC)
          </div>
          <div className="mt-2 text-2xl font-semibold text-white tabular-nums">
            ${kpis?.gross_volume_usd ?? "0.00"}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {kpis?.settled_count ?? 0} settled payments
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
          <div className="text-xs font-medium tracking-wide text-slate-400 uppercase">
            Provider Revenue
          </div>
          <div className="mt-2 text-2xl font-semibold text-emerald-400 tabular-nums">
            ${kpis?.provider_revenue_usd ?? "0.00"}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Platform fee: ${kpis?.platform_fee_usd ?? "0.00"}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
          <div className="text-xs font-medium tracking-wide text-slate-400 uppercase">
            Active Routes
          </div>
          <div className="mt-2 text-2xl font-semibold text-white tabular-nums">
            {kpis?.active_routes ?? 0}
            <span className="text-sm font-normal text-slate-500"> / {kpis?.total_routes ?? 0}</span>
          </div>
          <Link href="/routes" className="mt-1 inline-block text-xs text-emerald-400 hover:underline">
            Manage routes
          </Link>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
          <div className="text-xs font-medium tracking-wide text-slate-400 uppercase">
            Agent Firewall
          </div>
          <div className="mt-2 text-2xl font-semibold text-white tabular-nums">
            {kpis?.active_policies ?? 0} active
          </div>
          <div className="mt-1 text-xs text-slate-400">
            <span className={(kpis?.frozen_policies ?? 0) > 0 ? "text-rose-400 font-medium" : ""}>
              {kpis?.frozen_policies ?? 0} frozen
            </span>{" "}
            · {kpis?.blocked_count ?? 0} blocked
          </div>
        </div>
      </div>

      <section className="mt-8 rounded-xl border border-slate-800 bg-[#0d1322]">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-white">Recent Ledger Activity</h2>
          <Link href="/ledger" className="text-xs font-medium text-emerald-400 hover:underline">
            View full ledger
          </Link>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-900/60 text-xs text-slate-400 uppercase">
              <tr>
                <th className="px-5 py-3">Route</th>
                <th className="px-5 py-3">Policy</th>
                <th className="px-5 py-3">Amount</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {!data || data.recent_ledger.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-sm text-slate-500">
                    No ledger activity yet.
                  </td>
                </tr>
              ) : (
                data.recent_ledger.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-900/40">
                    <td className="px-5 py-3 font-mono text-xs text-slate-200">
                      {row.route_slug ?? "—"}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-300">{row.policy_name ?? "—"}</td>
                    <td className="px-5 py-3 font-mono text-xs text-white tabular-nums">
                      ${row.amount_usd}
                    </td>
                    <td className="px-5 py-3">
                      <StatusBadge status={row.latest_status} />
                    </td>
                    <td className="px-5 py-3 font-mono text-xs text-slate-400">
                      {row.block_reason
                        ? row.block_reason
                        : row.tx_hash
                          ? `${row.tx_hash.slice(0, 10)}...${row.tx_hash.slice(-6)}`
                          : "—"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </AppShell>
  );
}

