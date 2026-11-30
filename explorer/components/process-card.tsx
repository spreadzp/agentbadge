import Link from "next/link";
import type { ExplorerProcess } from "@/lib/contract";
import { shortId } from "@/lib/format";

/** Process card — renders contract fields verbatim. Status is the
 *  source-native string (G51: no normalization in the shell); the
 *  three axes are object-scope trust fields from the card itself. */
export function ProcessCard({ process }: { process: ExplorerProcess }) {
  return (
    <Link
      href={`/processes/${encodeURIComponent(process.processId)}`}
      className="block rounded-lg border border-line bg-panel px-4 py-3 transition-colors hover:border-link"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-mono text-[13px] text-ink">
          {shortId(process.processId, 18)}
        </span>
        <span className="font-mono text-[11px] text-warn">
          {process.status}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-dim">
        <span>{process.sourceRef.type}</span>
        <span>{process.reality}</span>
        <span>{process.environment}</span>
        <span>{process.operatingMode}</span>
      </div>
      <div className="mt-1 font-mono text-[11px] text-faint">
        provenance {process.trust.provenanceStatus} · verification{" "}
        {process.trust.verificationStatus}
      </div>
    </Link>
  );
}
