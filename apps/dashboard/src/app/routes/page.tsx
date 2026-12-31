"use client";

import { useCallback, useEffect, useState } from "react";
import { type AccountProfile, AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";

interface RouteItem {
  id: string;
  slug: string;
  protocol: "rest" | "mcp";
  upstream_url: string;
  http_method: string | null;
  path_pattern: string | null;
  mcp_tool_name: string | null;
  price_micro_usdc: string;
  price_usd: string;
  platform_fee_bps: number;
  network: string;
  is_active: boolean;
  gateway_url: string;
}

export default function RoutesPage() {
  const [routes, setRoutes] = useState<RouteItem[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Payout wallet re-auth state
  const [payoutWallet, setPayoutWallet] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [savingWallet, setSavingWallet] = useState(false);

  // Create route state
  const [slug, setSlug] = useState("");
  const [protocol, setProtocol] = useState<"rest" | "mcp">("rest");
  const [upstreamUrl, setUpstreamUrl] = useState("");
  const [mcpToolName, setMcpToolName] = useState("");
  const [priceUsd, setPriceUsd] = useState("1.00");
  const [feeBps, setFeeBps] = useState("150");
  const [creating, setCreating] = useState(false);

  const loadRoutes = useCallback(async () => {
    const res = await fetch("/api/routes", { credentials: "same-origin" });
    if (res.ok) {
      const data = (await res.json()) as { routes: RouteItem[] };
      setRoutes(data.routes);
    }
  }, []);

  useEffect(() => {
    void loadRoutes();
  }, [loadRoutes]);

  const handleAccountLoaded = useCallback((account: AccountProfile) => {
    if (account.payout_wallet) {
      setPayoutWallet((prev) => prev || account.payout_wallet || "");
    }
  }, []);

  async function handleSaveWallet(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    setSavingWallet(true);
    try {
      const res = await fetch("/api/account/payout-wallet", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          payout_wallet: payoutWallet.trim(),
          current_password: currentPassword,
        }),
      });
      const data = (await res.json()) as { message?: string };
      if (!res.ok) {
        setError(data.message || "Failed to update payout wallet.");
        return;
      }
      setCurrentPassword("");
      setMessage("Payout wallet updated and recorded in audit log.");
    } finally {
      setSavingWallet(false);
    }
  }

  async function handleCreateRoute(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    setCreating(true);
    try {
      const parsedFee = Number.parseInt(feeBps, 10);
      const body: Record<string, unknown> = {
        slug: slug.trim(),
        protocol,
        upstream_url: upstreamUrl.trim(),
        price_usd: priceUsd.trim(),
        platform_fee_bps: Number.isNaN(parsedFee) ? 150 : parsedFee,
      };
      if (protocol === "mcp") {
        body.mcp_tool_name = mcpToolName.trim();
      }
      const res = await fetch("/api/routes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { message?: string };
      if (!res.ok) {
        setError(data.message || "Failed to create route.");
        return;
      }
      setSlug("");
      setUpstreamUrl("");
      setMcpToolName("");
      setMessage("Paid route created.");
      await loadRoutes();
    } finally {
      setCreating(false);
    }
  }

  async function handleToggleActive(route: RouteItem) {
    setError(null);
    const res = await fetch(`/api/routes/${route.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ is_active: !route.is_active }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { message?: string };
      setError(data.message || "Failed to update route status.");
      return;
    }
    await loadRoutes();
  }

  async function copyGatewayUrl(route: RouteItem) {
    await navigator.clipboard.writeText(route.gateway_url);
    setCopiedId(route.id);
    setTimeout(() => setCopiedId((prev) => (prev === route.id ? null : prev)), 1500);
  }

  return (
    <AppShell
      title="Paid Routes & Payout Wallet"
      subtitle="Register paid REST and MCP endpoints and manage your settlement payout wallet."
      onAccountLoaded={handleAccountLoaded}
    >
      {error && (
        <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {error}
        </div>
      )}
      {message && (
        <div className="mb-4 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
          {message}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Payout Wallet Card */}
        <section className="rounded-xl border border-slate-800 bg-[#0d1322] p-5">
          <h2 className="text-sm font-semibold text-white">Payout Wallet</h2>
          <p className="mt-1 text-xs text-slate-400">
            Requires password confirmation before updating your settlement address.
          </p>
          <form onSubmit={handleSaveWallet} className="mt-4 space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">EVM Wallet Address</label>
              <input
                type="text"
                required
                value={payoutWallet}
                onChange={(e) => setPayoutWallet(e.target.value)}
                placeholder="0x..."
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Current Password</label>
              <input
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Confirm password"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <button
              type="submit"
              disabled={savingWallet}
              className="w-full rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
            >
              {savingWallet ? "Updating..." : "Update Payout Wallet"}
            </button>
          </form>
        </section>

        {/* Create Route Form */}
        <section className="rounded-xl border border-slate-800 bg-[#0d1322] p-5 lg:col-span-2">
          <h2 className="text-sm font-semibold text-white">Create Paid Route</h2>
          <form onSubmit={handleCreateRoute} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Route Slug</label>
              <input
                type="text"
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="weather-mcp"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Protocol</label>
              <select
                value={protocol}
                onChange={(e) => setProtocol(e.target.value === "mcp" ? "mcp" : "rest")}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white outline-none focus:border-emerald-500"
              >
                <option value="rest">REST (/p/slug)</option>
                <option value="mcp">MCP (/mcp/slug)</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs text-slate-400">Upstream URL</label>
              <input
                type="url"
                required
                value={upstreamUrl}
                onChange={(e) => setUpstreamUrl(e.target.value)}
                placeholder="https://api.example.com/v1/resource"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            {protocol === "mcp" && (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs text-slate-400">MCP Tool Name</label>
                <input
                  type="text"
                  required
                  value={mcpToolName}
                  onChange={(e) => setMcpToolName(e.target.value)}
                  placeholder="weather_lookup"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
                />
              </div>
            )}
            <div>
              <label className="mb-1 block text-xs text-slate-400">Price (USDC decimal string)</label>
              <input
                type="text"
                required
                value={priceUsd}
                onChange={(e) => setPriceUsd(e.target.value)}
                placeholder="0.005"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Platform Fee (bps, 0–500)</label>
              <input
                type="number"
                min={0}
                max={500}
                required
                value={feeBps}
                onChange={(e) => setFeeBps(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={creating}
                className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {creating ? "Creating..." : "Create Route"}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Routes List */}
      <section className="mt-8 rounded-xl border border-slate-800 bg-[#0d1322]">
        <div className="border-b border-slate-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-white">Registered Routes ({routes.length})</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-900/60 text-xs text-slate-400 uppercase">
              <tr>
                <th className="px-5 py-3">Slug</th>
                <th className="px-5 py-3">Protocol</th>
                <th className="px-5 py-3">Price</th>
                <th className="px-5 py-3">Gateway URL</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {routes.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-sm text-slate-500">
                    No paid routes registered yet.
                  </td>
                </tr>
              ) : (
                routes.map((route) => (
                  <tr key={route.id} className="hover:bg-slate-900/40">
                    <td className="px-5 py-3 font-mono text-xs text-white">
                      {route.slug}
                      {route.mcp_tool_name && (
                        <div className="text-[11px] text-slate-500">tool: {route.mcp_tool_name}</div>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <StatusBadge status={route.protocol} />
                    </td>
                    <td className="px-5 py-3 font-mono text-xs text-emerald-300 tabular-nums">
                      ${route.price_usd}
                      <span className="ml-1 text-[11px] text-slate-500">({route.platform_fee_bps} bps)</span>
                    </td>
                    <td className="px-5 py-3">
                      <button
                        type="button"
                        onClick={() => void copyGatewayUrl(route)}
                        className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-[11px] text-slate-300 hover:border-slate-500 hover:text-white"
                      >
                        {copiedId === route.id ? "Copied!" : route.gateway_url}
                      </button>
                    </td>
                    <td className="px-5 py-3">
                      <StatusBadge status={route.is_active ? "active" : "inactive"} />
                    </td>
                    <td className="px-5 py-3">
                      <button
                        type="button"
                        onClick={() => void handleToggleActive(route)}
                        className="rounded-md border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                      >
                        {route.is_active ? "Disable" : "Enable"}
                      </button>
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

