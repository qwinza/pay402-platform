"use client";

import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";

interface LedgerEntry {
  id: string;
  request_id: string;
  route_slug: string | null;
  policy_name: string | null;
  payer_wallet: string | null;
  amount_usd: string;
  fee_usd: string;
  latest_status: string;
  tx_hash: string | null;
  block_reason: string | null;
  latency_ms: number | null;
  created_at: string;
}

interface AuditEntry {
  id: string;
  actor_type: string;
  event_type: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

const STATUS_OPTIONS = [
  "",
  "settled",
  "blocked_firewall",
  "aborted_upstream_fail",
  "settling",
  "manual_review",
];

export default function LedgerPage() {
  const [tab, setTab] = useState<"ledger" | "audit">("ledger");
  const [statusFilter, setStatusFilter] = useState("");
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [events, setEvents] = useState<AuditEntry[]>([]);

  const loadLedger = useCallback(async () => {
    const query = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : "";
    const res = await fetch(`/api/ledger${query}`, { credentials: "same-origin" });
    if (res.ok) {
      const data = (await res.json()) as { entries: LedgerEntry[] };
      setEntries(data.entries);
    }
  }, [statusFilter]);

  const loadAudit = useCallback(async () => {
    const res = await fetch("/api/audit", { credentials: "same-origin" });
    if (res.ok) {
      const data = (await res.json()) as { events: AuditEntry[] };
      setEvents(data.events);
    }
  }, []);

  useEffect(() => {
    if (tab === "ledger") {
      void loadLedger();
    } else {
      void loadAudit();
    }
  }, [tab, loadLedger, loadAudit]);

  return (
    <AppShell
      title="Ledger & Audit Trail"
      subtitle="Append-only settlement history and immutable security audit events."
    >
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-lg border border-slate-800 bg-[#0d1322] p-1">
          <button
            type="button"
            onClick={() => setTab("ledger")}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition ${
              tab === "ledger" ? "bg-emerald-500/15 text-emerald-300" : "text-slate-400 hover:text-white"
            }`}
          >
            Payment Ledger
          </button>
          <button
            type="button"
            onClick={() => setTab("audit")}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition ${
              tab === "audit" ? "bg-emerald-500/15 text-emerald-300" : "text-slate-400 hover:text-white"
            }`}
          >
            Audit Trail
          </button>
        </div>

        {tab === "ledger" && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-slate-700 bg-[#0d1322] px-3 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-500"
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt || "all"} value={opt}>
                {opt ? opt.replace(/_/g, " ") : "All statuses"}
              </option>
            ))}
          </select>
        )}
      </div>

      {tab === "ledger" ? (
        <section className="overflow-x-auto rounded-xl border border-slate-800 bg-[#0d1322]">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-900/60 text-xs text-slate-400 uppercase">
              <tr>
                <th className="px-4 py-3">Time</th>
                <th className="px-4 py-3">Route / Policy</th>
                <th className="px-4 py-3">Amount (Fee)</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Tx / Block Reason</th>
                <th className="px-4 py-3">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-sm text-slate-500">
                    No ledger rows match the current filter.
                  </td>
                </tr>
              ) : (
                entries.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-900/40">
                    <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-slate-400">
                      {new Date(row.created_at).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-xs">
                      <div className="font-mono text-white">{row.route_slug ?? "—"}</div>
                      <div className="text-[11px] text-slate-500">{row.policy_name ?? "No policy"}</div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-200 tabular-nums">
                      ${row.amount_usd}
                      <span className="ml-1 text-[11px] text-slate-500">(${row.fee_usd})</span>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={row.latest_status} />
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-300">
                      {row.block_reason ? (
                        <span className="text-rose-300">{row.block_reason}</span>
                      ) : row.tx_hash ? (
                        <span>
                          {row.tx_hash.slice(0, 12)}...{row.tx_hash.slice(-6)}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-400 tabular-nums">
                      {row.latency_ms !== null ? `${row.latency_ms} ms` : "—"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      ) : (
        <section className="overflow-x-auto rounded-xl border border-slate-800 bg-[#0d1322]">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-900/60 text-xs text-slate-400 uppercase">
              <tr>
                <th className="px-4 py-3">Time</th>
                <th className="px-4 py-3">Event</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Metadata</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {events.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-sm text-slate-500">
                    No audit events recorded yet.
                  </td>
                </tr>
              ) : (
                events.map((ev) => (
                  <tr key={ev.id} className="hover:bg-slate-900/40">
                    <td className="px-4 py-3 font-mono text-[11px] whitespace-nowrap text-slate-400">
                      {new Date(ev.created_at).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-emerald-300">{ev.event_type}</td>
                    <td className="px-4 py-3 text-xs text-slate-300">{ev.actor_type}</td>
                    <td className="px-4 py-3 font-mono text-[11px] break-all text-slate-400">
                      {JSON.stringify(ev.metadata)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </section>
      )}
    </AppShell>
  );
}

