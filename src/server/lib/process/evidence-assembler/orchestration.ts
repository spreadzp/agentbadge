/**
 * SLICE-244-3 §9: assembly persistence orchestration. Retry semantics per
 * spec: a same-evaluation retry reuses the persisted input byte-for-byte —
 * never reassembly, never merge, never "latest wins". A byte-conflict on
 * the same evaluation key is terminal corruption. evaluationAt is monotone
 * per shipment/hop, enforced both in memory (resolveEvaluationAt) and in
 * the store (EVIDENCE_ASSEMBLY_MONOTONICITY). Retryable aborts and terminal
 * errors persist NOTHING.
 */
import { randomUUID } from "node:crypto";

import {
  EvidenceAssemblyStoreError,
  type EvidenceAssemblyStore,
} from "@agentbadge/database";

import { assembleEvidence, type AssembleArgs, type AssemblyOutcome } from "./assemble.js";
import { EvidenceProviderError } from "./provider.js";
import { resolveEvaluationAt, type SnapshotManifest } from "./snapshot-manifest.js";

export interface AssembleAndPersistArgs extends Omit<AssembleArgs, "evaluationAt" | "ingestWatermarkSeq" | "registryVersion"> {
  evidenceAssemblies: EvidenceAssemblyStore;
  /** Wall clock for THIS attempt — never enters committed output unless it
   *  becomes the evaluationAt of a fresh evaluation. */
  now: string;
  /** True for a retry of the same evaluation (crash recovery); false/absent
   *  for a refresh/new evaluation. */
  retry?: boolean;
}

interface WatermarkProvider {
  visibleWatermarkSeq?(): Promise<bigint>;
  visibleRegistryVersion?(): Promise<bigint>;
}

export type PersistOutcome =
  | (Extract<AssemblyOutcome, { kind: "assembled" }> & {
      evaluationAt: string;
      reusedPersistedInput: boolean;
    })
  | { kind: "retryable_abort"; reason: string }
  | { kind: "terminal_error"; reason: string };

export async function assembleAndPersist(args: AssembleAndPersistArgs): Promise<PersistOutcome> {
  const store = args.evidenceAssemblies;

  // ─── snapshot cuts: read at assembly start, fix in the manifest ──
  const wp = args.provider as WatermarkProvider;
  let ingestWatermarkSeq: bigint;
  let registryVersion: bigint;
  try {
    if (typeof wp.visibleWatermarkSeq !== "function" || typeof wp.visibleRegistryVersion !== "function") {
      return { kind: "terminal_error", reason: "provider does not expose snapshot watermarks" };
    }
    [ingestWatermarkSeq, registryVersion] = await Promise.all([
      wp.visibleWatermarkSeq(),
      wp.visibleRegistryVersion(),
    ]);
  } catch (err) {
    return {
      kind: "retryable_abort",
      reason: `watermark capture failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // ─── evaluationAt resolution: persisted state is authoritative ────
  let prior;
  try {
    prior = await store.latestAssembly(args.shipmentId, args.hopIndex);
  } catch (err) {
    return {
      kind: "retryable_abort",
      reason: `assembly lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let evaluationAt: string;
  try {
    evaluationAt = resolveEvaluationAt({
      prior: prior ? ({ evaluationAt: prior.evaluationAt } as SnapshotManifest) : undefined,
      now: args.now,
      retry: args.retry === true,
    });
  } catch (err) {
    return { kind: "terminal_error", reason: err instanceof Error ? err.message : String(err) };
  }

  // ─── retry reuse: same-evaluation retry returns persisted bytes ───
  if (args.retry === true && prior !== null && prior.evaluationAt === evaluationAt) {
    const persistedInput = prior.gateInput;
    const persistedPartition = (prior.partition ?? {}) as {
      counts?: Record<string, number>;
      quarantinedReasonCounts?: Record<string, number>;
      registryFingerprint?: Extract<PersistOutcome, { kind: "assembled" }>["registryFingerprint"];
      disputeResolutionFacts?: Extract<PersistOutcome, { kind: "assembled" }>["disputeResolutionFacts"];
    };
    if (!persistedPartition.registryFingerprint || !persistedPartition.disputeResolutionFacts) {
      return {
        kind: "terminal_error",
        reason: "persisted assembly missing registry fingerprint or dispute resolution facts — storage contract corruption",
      };
    }
    return {
      kind: "assembled",
      manifest: prior.manifest as SnapshotManifest,
      // Validated against the core schema before the original write — the
      // store only ever holds bytes that passed GateInputSchema.
      gateInput: persistedInput as never,
      gateInputDigest: prior.gateInputDigest,
      candidateDigest: prior.candidateDigest,
      coreSchemaValid: true,
      partitionCounts: persistedPartition.counts ?? {},
      quarantinedReasonCounts: persistedPartition.quarantinedReasonCounts ?? {},
      registryFingerprint: persistedPartition.registryFingerprint,
      disputeResolutionFacts: persistedPartition.disputeResolutionFacts,
      evaluationAt,
      reusedPersistedInput: true,
    };
  }

  // ─── fresh assembly ──────────────────────────────────────────────
  const outcome = await assembleEvidence({
    ...args,
    evaluationAt,
    ingestWatermarkSeq,
    registryVersion,
  });
  if (outcome.kind !== "assembled") {
    return outcome;
  }

  // ─── atomic persist; conflict/monotonicity classify deterministically ──
  try {
    await store.insertAssembly({
      assemblyId: `asm-${randomUUID()}`,
      shipmentId: args.shipmentId,
      hopIndex: args.hopIndex,
      evaluationAt,
      manifestDigest: outcome.manifest.manifestDigest,
      gateInputDigest: outcome.gateInputDigest,
      candidateDigest: outcome.candidateDigest,
      manifest: outcome.manifest,
      partition: {
        counts: outcome.partitionCounts,
        quarantinedReasonCounts: outcome.quarantinedReasonCounts,
        registryFingerprint: outcome.registryFingerprint,
        disputeResolutionFacts: outcome.disputeResolutionFacts,
      },
      gateInput: outcome.gateInput,
    });
  } catch (err) {
    if (err instanceof EvidenceAssemblyStoreError) {
      if (err.code === "EVIDENCE_ASSEMBLY_CONFLICT") {
        return {
          kind: "terminal_error",
          reason: `byte-conflict on committed evaluation key — terminal corruption, never silent choice: ${err.message}`,
        };
      }
      if (err.code === "EVIDENCE_ASSEMBLY_MONOTONICITY") {
        return { kind: "terminal_error", reason: err.message };
      }
    }
    if (err instanceof EvidenceProviderError) {
      return { kind: "retryable_abort", reason: err.message };
    }
    return {
      kind: "retryable_abort",
      reason: `assembly persist failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { ...outcome, evaluationAt, reusedPersistedInput: false };
}
