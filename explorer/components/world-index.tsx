import Link from "next/link";
import type { ExplorerMapDescriptor, WorldView } from "@/lib/contract";
import { SnapshotStamp } from "./snapshot-stamp";
import type { SnapshotMeta } from "@/lib/contract";

/** World index — the world-view cards and their maps (D-266-23:
 *  a WorldView is a viewing-mode configuration; its mode label is
 *  shown plainly so LIVE vs RECORDED is never ambiguous). */
export function WorldIndex({
  worlds,
  mapsByWorld,
  failedWorlds,
  snapshot,
}: {
  worlds: WorldView[];
  mapsByWorld: Map<string, ExplorerMapDescriptor[]>;
  /** worlds whose map-list fetch failed — shown as an honest error,
   *  never as an empty world (268-08 audit M-7) */
  failedWorlds?: ReadonlySet<string>;
  snapshot: SnapshotMeta;
}) {
  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold text-ink">Explorer worlds</h1>
        <SnapshotStamp snapshot={snapshot} />
      </div>
      <div className="grid gap-4">
        {worlds.map((w) => (
          <section
            key={w.worldViewId}
            className="rounded-xl border border-line bg-panel p-5"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold text-ink">{w.label}</h2>
              <span
                className={`font-mono text-[11px] uppercase tracking-[0.2em] ${
                  w.mode === "LIVE" ? "text-ok" : "text-warn"
                }`}
              >
                {w.mode}
              </span>
            </div>
            {w.description ? (
              <p className="mt-1 text-sm text-dim">{w.description}</p>
            ) : null}
            {failedWorlds?.has(w.worldViewId) ? (
              <p
                role="alert"
                className="mt-4 rounded-lg border border-bad/40 bg-bad-soft px-4 py-3 font-mono text-[12px] text-bad"
              >
                map list unavailable — world fetch failed; the world is
                not shown as empty
              </p>
            ) : null}
            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {(mapsByWorld.get(w.worldViewId) ?? []).map((m) => (
                <li key={m.ref.mapId}>
                  <Link
                    href={`/maps/${encodeURIComponent(m.ref.mapId)}`}
                    className="block rounded-lg border border-line bg-panel-2 px-4 py-3 transition-colors hover:border-link"
                  >
                    <div className="font-mono text-[13px] text-ink">
                      {m.ref.mapId}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-faint">
                      {m.coordinateSpace.type} · {m.contentInterpretation} ·{" "}
                      {m.servedSourceTypes.join(", ")}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
