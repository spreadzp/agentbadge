/**
 * EPIC-267 / SLICE-267-03 — DemoTaskView → Explorer contract.
 * Thin transform ONLY (G51): statuses/economics verbatim; reconcile
 * states (CONFIRMED/INCONSISTENT) are the source's honesty markers —
 * copied, never reinterpreted. `environment` = source-level constant
 * (escrow chain), injected.
 */

import type {
  DemoTaskView,
  DemoTimelineItem,
} from "../process-demo/read-model-contracts";
import type {
  ExplorerEnvironment,
  ExplorerEvidenceRef,
  ExplorerObligation,
  ExplorerProcessDetail,
  ExplorerStep,
  ExplorerTimelineEntry,
} from "./contract";

const ISO = (ms: number) => new Date(ms).toISOString();

/** Timeline `detail` is `.passthrough()` on the source schema — copy
 *  only DECLARED keys. An undeclared future field is dropped, never
 *  leaked through the open record (D-266-10: under-sharing is the
 *  safe failure direction). */
const DETAIL_WHITELIST = new Set([
  "eventKind",
  "prNumber",
  "commitSha",
  "actorLogin",
  "url",
  "conclusion",
  "decision",
  "reasonCodes",
  "txHash",
  "amount",
  "signalKind",
  "usedTokens",
  "budgetTokens",
  "state",
  "stateReason",
  "headSha",
  "baseSha",
  "reason",
]);
const detailOf = (
  detail: DemoTimelineItem["detail"],
): Record<string, unknown> | undefined => {
  if (detail === undefined) return undefined;
  const out = Object.fromEntries(
    Object.entries(detail).filter(([k, v]) => DETAIL_WHITELIST.has(k) && v !== undefined),
  );
  return Object.keys(out).length === 0 ? undefined : out;
};

/** Evidence card only when the source names a verifiable artifact
 *  (digest or link) — a card with no reference proves nothing, so the
 *  item is honestly omitted, never placeholder-hashed. */
const demoEvidence = (item: DemoTimelineItem): ExplorerEvidenceRef | null => {
  const ref =
    item.detail?.commitSha ?? item.detail?.headSha ?? item.detail?.url;
  if (ref === undefined) return null;
  return {
    type: item.detail?.eventKind ?? "artifact",
    hash: ref,
    issuedAt: ISO(item.at),
    issuer: { type: item.source },
    verdict: item.detail?.conclusion ?? item.detail?.decision,
    verifyUrl: item.detail?.url,
  };
};

/** demo-task → ExplorerProcessDetail (DemoTaskView verbatim). */
export function demoTaskToExplorer(
  view: DemoTaskView,
  environment: ExplorerEnvironment,
): ExplorerProcessDetail {
  const sourceRef = { type: "process-demo-task", id: view.taskId };
  const execSteps: ExplorerStep[] = view.executions.map((ex, i) => ({
    stepId: `execution:${ex.executionId}`,
    index: i,
    kind: "execution",
    status: ex.state,
    label: ex.role,
    // Canonical ref chain (D-266-39): step → its source process.
    sourceRef,
    participants: [
      {
        slot: ex.role,
        agentId: ex.agentId,
        label: ex.githubIdentity,
        address: ex.wallet === "" ? undefined : ex.wallet,
      },
    ],
    provenance: { assertedBy: ex.agentId },
    evidence: [],
  }));
  const obligationSteps: ExplorerStep[] = view.settlement.obligations.map(
    (o, i) => ({
      stepId: `obligation:${o.role}`,
      index: execSteps.length + i,
      kind: "obligation",
      status: o.status,
      label: o.role,
      sourceRef,
    }),
  );

  // Evidence timeline items → the execution step with a matching role
  // when that match is unique; otherwise the process-level list —
  // never attach by guess.
  const execByRole = new Map<string, ExplorerStep[]>();
  for (const s of execSteps) {
    const list = execByRole.get(s.label ?? "") ?? [];
    list.push(s);
    execByRole.set(s.label ?? "", list);
  }
  const looseEvidence: ExplorerEvidenceRef[] = [];
  for (const item of view.timeline) {
    if (item.kind !== "evidence") continue;
    const ref = demoEvidence(item);
    if (ref === null) continue;
    const targets = item.role === undefined ? [] : (execByRole.get(item.role) ?? []);
    if (targets.length === 1) targets[0]!.evidence = [ref];
    else looseEvidence.push(ref);
  }
  for (const s of execSteps) {
    if (s.evidence?.length === 0) delete s.evidence;
  }
  // Verdict signature is a public-verifiable artifact — evidence card,
  // not credentials (D-266-11).
  if (view.verification.signature !== null) {
    looseEvidence.push({
      type: "verdict_signature",
      hash: view.verification.signature,
      issuedAt:
        view.verification.decidedAtMs === null
          ? undefined
          : ISO(view.verification.decidedAtMs),
      issuer: { type: "signer", label: view.verification.signer ?? undefined },
      verdict: view.verification.decision ?? view.verification.state,
    });
  }

  const detail = [
    view.verification.decision,
    ...(view.verification.reasonCodes ?? []),
  ]
    .filter(Boolean)
    .join(": ");
  const verificationStatus =
    view.verification.state === "accepted"
      ? ("ACCEPTED" as const)
      : view.verification.state === "rejected"
        ? ("REJECTED" as const)
        : ("PENDING" as const);

  return {
    processId: view.taskId,
    sourceRef,
    reality: "DIGITAL",
    environment,
    operatingMode: "LIVE",
    domain: "DIGITAL_SERVICE",
    status: view.status,
    trust: {
      reality: "DIGITAL",
      environment,
      operatingMode: "LIVE",
      sourceRef,
      // Chain-verified settlement + asserted execution claims (MIXED);
      // SOURCE_VERIFIED only when the reconcile report confirms.
      provenanceStatus: "MIXED",
      verificationStatus,
      verificationDetail: detail === "" ? undefined : detail,
    },
    timeline: view.timeline.map(
      (t, i): ExplorerTimelineEntry => ({
        ordinal: i,
        kind: t.kind,
        ts: ISO(t.at),
        producer: t.source,
        detail: detailOf(t.detail),
      }),
    ),
    steps: [...execSteps, ...obligationSteps],
    economics: {
      obligations: view.settlement.obligations.map(
        (o): ExplorerObligation => ({
          id: o.jobRef,
          role: o.role,
          amount: o.amount,
          currency: o.currency,
          status: o.status,
          condition: o.condition,
          txRefs: (() => {
            const refs: Record<string, string> = {};
            if (o.depositTxHash !== null) refs.deposit = o.depositTxHash;
            if (o.releaseTxHash !== null) refs.release = o.releaseTxHash;
            if (o.reclaimTxHash !== null) refs.reclaim = o.reclaimTxHash;
            return Object.keys(refs).length === 0 ? undefined : refs;
          })(),
        }),
      ),
      settled: view.economics.settled,
      // Verbatim economics incl. tokens — resources, never money.
      metrics: {
        escrowed: view.economics.escrowed,
        refunded: view.economics.refunded,
        actualPaid: view.economics.actualPaid,
        delta: view.economics.delta,
        deltaPct: view.economics.deltaPct,
        budgetSignal: view.economics.budgetSignal,
        tokens: view.economics.tokens,
        settlementState: view.settlement.state,
      },
    },
    evidence: looseEvidence.length > 0 ? looseEvidence : undefined,
    limits: [
      "settlement is escrow-fact, not real-world delivery proof",
      "verification is acceptance verdict, not code audit",
      ...(view.settlement.state === "inconsistent" ||
      view.settlement.obligations.some((o) => o.status === "INCONSISTENT")
        ? ["settlement INCONSISTENT — chain facts diverge from ledger"]
        : []),
    ],
  };
}
