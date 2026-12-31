"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export interface AccountProfile {
  id: string;
  email: string;
  payout_wallet: string | null;
}

const NAV_ITEMS = [
  { href: "/", label: "Overview" },
  { href: "/routes", label: "Paid Routes" },
  { href: "/firewall", label: "Agent Firewall" },
  { href: "/ledger", label: "Ledger & Audit" },
];

export function AppShell({
  title,
  subtitle,
  children,
  onAccountLoaded,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  onAccountLoaded?: (account: AccountProfile) => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [account, setAccount] = useState<AccountProfile | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me", { credentials: "same-origin" })
      .then(async (res) => {
        if (res.status === 401) {
          router.replace("/login");
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { account: AccountProfile };
        if (active) {
          setAccount(data.account);
          onAccountLoaded?.(data.account);
        }
      })
      .finally(() => {
        if (active) setLoadingAuth(false);
      });
    return () => {
      active = false;
    };
  }, [router, onAccountLoaded]);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } finally {
      router.replace("/login");
    }
  }

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100 md:flex">
      {/* Sidebar */}
      <aside className="flex w-full flex-col justify-between border-b border-slate-800/80 bg-[#0d1322] p-4 md:min-h-screen md:w-64 md:border-r md:border-b-0">
        <div>
          <Link href="/" className="mb-8 flex items-center gap-2.5 px-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 ring-1 ring-emerald-500/40">
              <svg
                className="h-4 w-4 text-emerald-400"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth={2}
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 2.25 4.5 5.625v6.75c0 4.55 3.195 8.76 7.5 9.875 4.305-1.115 7.5-5.325 7.5-9.875v-6.75L12 2.25Z"
                />
              </svg>
            </div>
            <div>
              <div className="text-sm font-semibold tracking-tight text-white">Pay402</div>
              <div className="text-[11px] text-slate-400">Control Plane</div>
            </div>
          </Link>

          <nav className="flex gap-1 overflow-x-auto md:flex-col">
            {NAV_ITEMS.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition ${
                    isActive
                      ? "bg-emerald-500/12 text-emerald-300 ring-1 ring-emerald-500/25"
                      : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-100"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="mt-6 border-t border-slate-800/80 pt-4">
          {account ? (
            <div className="mb-3 rounded-lg bg-slate-900/70 px-3 py-2 text-xs">
              <div className="truncate font-medium text-slate-200">{account.email}</div>
              <div className="mt-1 truncate font-mono text-[11px] text-slate-400">
                {account.payout_wallet
                  ? `${account.payout_wallet.slice(0, 6)}...${account.payout_wallet.slice(-4)}`
                  : "No payout wallet set"}
              </div>
            </div>
          ) : (
            <div className="mb-3 h-12 rounded-lg bg-slate-900/50" />
          )}
          <button
            type="button"
            onClick={handleLogout}
            disabled={loggingOut}
            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:bg-slate-800 hover:text-white disabled:opacity-50"
          >
            {loggingOut ? "Signing out..." : "Sign Out"}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 px-5 py-6 md:px-8 md:py-8">
        <header className="mb-6 flex flex-col justify-between gap-2 border-b border-slate-800/80 pb-4 sm:flex-row sm:items-end">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white">{title}</h1>
            {subtitle && <p className="mt-1 text-sm text-slate-400">{subtitle}</p>}
          </div>
        </header>

        {loadingAuth ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-8 text-center text-sm text-slate-400">
            Verifying session...
          </div>
        ) : (
          children
        )}
      </main>
    </div>
  );
}

