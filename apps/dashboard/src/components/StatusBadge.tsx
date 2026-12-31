"use client";

export function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  let classes = "border-slate-700 bg-slate-800/80 text-slate-300";

  if (normalized === "settled" || normalized === "active") {
    classes = "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  } else if (
    normalized === "frozen" ||
    normalized === "blocked_firewall" ||
    normalized === "manual_review"
  ) {
    classes = "border-rose-500/40 bg-rose-500/15 text-rose-300";
  } else if (
    normalized === "settling" ||
    normalized === "reserved" ||
    normalized === "settle_failed_retrying" ||
    normalized === "challenged"
  ) {
    classes = "border-amber-500/35 bg-amber-500/10 text-amber-300";
  } else if (normalized === "aborted_upstream_fail" || normalized === "inactive") {
    classes = "border-slate-600 bg-slate-800 text-slate-400";
  } else if (normalized === "mcp") {
    classes = "border-indigo-500/35 bg-indigo-500/10 text-indigo-300";
  } else if (normalized === "rest") {
    classes = "border-sky-500/35 bg-sky-500/10 text-sky-300";
  }

  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium tracking-wide uppercase ${classes}`}
    >
      {status.replace(/_/g, " ")}
    </span>
  );
}

