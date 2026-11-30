import type { ExplorerProcessDetail } from "@/lib/contract";
import { SnapshotStamp } from "./snapshot-stamp";
import type { SnapshotMeta } from "@/lib/contract";
import { shortId } from "@/lib/format";

/**
 * Process view (268-01 skeleton) — verbatim render of the process
 * detail contract: axes/status, steps, canonical timeline, economics,
 * declared limits. The single detail surface with replay controls is
 * 268-05; this is the honest field dump that exercises the full read
 * path today. No status normalization — contract fields render as-is.
 */
export function ProcessView({
  process,
  snapshot,
}: {
  process: ExplorerProcessDetail;
  snapshot: SnapshotMeta;
}) {
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
            {process.sourceRef.type} · {process.sourceRef.id}
          </div>
          <h1 className="mt-1 font-mono text-lg text-ink">
            {shortId(process.processId, 28)}
          </h1>
        </div>
        <SnapshotStamp snapshot={snapshot} />
      </div>

      <section className="rounded-xl border border-line bg-panel p-5">
        <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12px]">
          <span className="text-warn">{process.status}</span>
          <span className="text-dim">{process.reality}</span>
          <span className="text-dim">{process.environment}</span>
          <span className="text-dim">{process.operatingMode}</span>
          {process.domain ? (
            <span className="text-dim">{String(process.domain)}</span>
          ) : null}
        </div>
        <div className="mt-2 font-mono text-[11px] text-faint">
          provenance {process.trust.provenanceStatus} · verification{" "}
          {process.trust.verificationStatus}
          {process.trust.verificationDetail
            ? ` · ${process.trust.verificationDetail}`
            : ""}
        </div>
      </section>

      <section aria-label="Steps" className="mt-6">
        <h2 className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
          steps
        </h2>
        <ul className="mt-3 grid gap-2">
          {process.steps.map((s) => (
            <li
              key={s.stepId}
              className="rounded-lg border border-line bg-panel px-4 py-3"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-mono text-[12px] text-ink">
                  {s.stepId}
                </span>
                <span className="font-mono text-[11px] text-warn">
                  {s.status}
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-faint">
                {s.kind}
                {s.label ? ` · ${s.label}` : ""}
                {s.advisoryFlags?.length
                  ? ` · flags: ${s.advisoryFlags.join(", ")}`
                  : ""}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Timeline" className="mt-6">
        <h2 className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
          canonical timeline
        </h2>
        <ol className="mt-3 space-y-1 font-mono text-[12px]">
          {process.timeline.map((t) => (
            <li
              key={t.ordinal}
              className="flex flex-wrap gap-x-3 gap-y-0.5 border-l border-line pl-3"
            >
              <span className="text-faint">#{t.ordinal}</span>
              <span className="text-ink">{t.kind}</span>
              <span className="text-dim">{t.ts}</span>
              {t.stepRef ? (
                <span className="text-faint">{t.stepRef}</span>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      {process.economics ? (
        <section aria-label="Economics" className="mt-6">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
            economics
          </h2>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {process.economics.obligations.map((o) => (
              <li
                key={o.id}
                className="rounded-lg border border-line bg-panel px-4 py-3 font-mono text-[12px]"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-ink">
                    {o.amount} {o.currency}
                  </span>
                  <span className="text-warn">{o.status}</span>
                </div>
                <div className="mt-1 text-[11px] text-faint">
                  {shortId(o.id, 20)}
                  {o.role ? ` · ${o.role}` : ""}
                  {o.condition ? ` · ${o.condition}` : ""}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-label="Declared limits" className="mt-6">
        <h2 className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
          what this view does not prove
        </h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-dim">
          {process.limits.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
