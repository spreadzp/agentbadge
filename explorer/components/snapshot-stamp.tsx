"use client";

/**
 * Snapshot stamp — the honest freshness indicator (D-266-8/31):
 * "Updated Ns ago" computed from snapshot.generatedAt, the
 * source-scoped snapshotVersion, and CONSISTENT/DEGRADED. Never
 * shows "live/realtime" — the contract is versioned polling.
 */
import { useEffect, useState } from "react";
import type { SnapshotMeta } from "@/lib/contract";
import { updatedAgo } from "@/lib/format";

export function SnapshotStamp({ snapshot }: { snapshot: SnapshotMeta }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const degraded = snapshot.consistency === "DEGRADED";
  return (
    <div
      className="inline-flex items-center gap-2 font-mono text-[11px]"
      title={`snapshot ${snapshot.snapshotVersion}`}
    >
      <span
        aria-hidden
        className={`inline-block h-1.5 w-1.5 rounded-full ${
          degraded ? "bg-warn" : "bg-ok"
        }`}
      />
      <span className="text-dim">
        updated {updatedAgo(snapshot.generatedAt, now)}
      </span>
      <span className="text-faint">·</span>
      <span className="text-faint">{snapshot.snapshotVersion}</span>
      {degraded ? (
        <span className="text-warn uppercase tracking-[0.14em]">degraded</span>
      ) : null}
    </div>
  );
}
