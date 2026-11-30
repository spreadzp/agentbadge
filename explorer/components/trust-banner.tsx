/**
 * EPIC-268 / SLICE-268-06 — the mandatory trust banner: SHELL chrome,
 * rendered outside map-package content so a package cannot alter or
 * suppress it (G52). Markings are words (LIVE/RECORDED/TESTNET…) plus
 * one honest sentence — never color alone, never aggregated (G53).
 *
 * Two mounts:
 *  - map/world surfaces: axes from the mounted ViewContext
 *  - object surfaces (process detail): axes + provenance/verification
 *    from the object's own TrustMetadata
 */
import { objectTrustLine, trustLine, type TrustAxes } from "@/lib/trust-chrome";
import type { TrustMetadata } from "@/lib/contract";

const TONE: Record<"ok" | "warn" | "dim", string> = {
  ok: "border-ok/40 text-ok",
  warn: "border-warn/40 text-warn",
  dim: "border-line text-dim",
};

export function TrustBanner({
  axes,
  trust,
}: {
  axes: TrustAxes;
  /** Object-scope provenance/verification words (verbatim, per-object). */
  trust?: TrustMetadata;
}) {
  const line = trustLine(axes);
  return (
    // Sticky under the site header — the mandatory trust chrome can
    // never be scrolled away on long pages (268-08 audit M-3); solid
    // background keeps it readable over scrolled content.
    <div
      role="note"
      aria-label="Trust markers"
      className={`sticky top-14 z-10 mb-4 rounded-lg border px-4 py-2.5 ${
        line.recorded
          ? "border-warn/50 bg-panel"
          : "border-line bg-panel"
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-faint">
          trust
        </span>
        <span className="flex flex-wrap gap-1.5" role="list">
          {line.chips.map((c) => (
            <span
              key={c.label}
              role="listitem"
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${TONE[c.tone]}`}
            >
              {c.label}
            </span>
          ))}
        </span>
        <span className="font-mono text-[11px] text-dim">
          — {line.headline}
        </span>
      </div>
      {axes.dataOrigin === "FIXTURE" ? (
        <div className="mt-1.5 border-t border-warn/30 pt-1.5 font-mono text-[11px] font-semibold tracking-[0.08em] text-warn">
          REFERENCE / TEST DATA — NOT A LIVE PROCESS
        </div>
      ) : null}
      {trust ? (
        <div className="mt-1.5 font-mono text-[10px] text-faint">
          {objectTrustLine(trust)} · per-object, not aggregated
        </div>
      ) : null}
    </div>
  );
}
