/** SLICE-241-1 helpers — deterministic software source events/assets/evidence. */
import type { ActorResolver } from "../resolver/actor-resolver";
import { refKey } from "../resolver/helpers";
import type { ActorRef } from "../resolver/types";
import type {
  AssetRef,
  ProcessEventProjection,
  ProjectionIssue,
  ProjectionSourceEvent,
  WorkflowRef,
} from "../projections/types";
import {
  jcsCanonical,
  keccak256Hex,
  normalizeHex64,
} from "../measurement/canonical";
import {
  EvidenceRefSchema,
  type EvidenceRef,
} from "../../process-runtime/types";
import type { SoftwareSpecInput } from "./types";

export const SOFTWARE_ADAPTER_ID = "software";
export const SOFTWARE_ADAPTER_VERSION = "0.1.0";
export const SOFTWARE_SOURCE = "software";
export const SOFTWARE_INPUT_SPEC = "software-input/1";

export interface SoftwareActorSlot {
  field: string;
  raw: string;
}

export interface ResolvedSoftwareActors {
  actorRefs: ActorRef[];
  byField: Map<string, ActorRef>;
  issues: ProjectionIssue[];
}

/** Content-derived sourceEvent id required by D-241-Q1: keccak256(JCS(input)). */
export function softwareInputDigest(input: unknown): string {
  return keccak256Hex(jcsCanonical(input));
}

export function softwareSourceEvent(
  input: unknown,
  sourceId: string,
  seq: number,
): ProjectionSourceEvent {
  return {
    spec: SOFTWARE_INPUT_SPEC,
    id: softwareInputDigest(input),
    source: SOFTWARE_SOURCE,
    sourceId,
    seq,
  };
}

export function softwareAssetRef(
  referenceType: "spec" | "commit" | "build" | "release",
  value: string,
  contentDigest?: { algorithm: string; value: string },
): AssetRef {
  return {
    assetType: "digital.artifact",
    domain: "software",
    externalReferences: [
      {
        namespace: "agentbadge:software",
        referenceType,
        value,
      },
    ],
    ...(contentDigest ? { contentDigest } : {}),
  };
}

export function specAssetRef(spec: SoftwareSpecInput): AssetRef {
  const digest =
    spec.digest && spec.digestAlgorithm
      ? { algorithm: spec.digestAlgorithm, value: normalizeHex64(spec.digest) }
      : undefined;
  return softwareAssetRef("spec", spec.id, digest);
}

export function commitAssetRef(sha: string): AssetRef {
  return softwareAssetRef("commit", sha, {
    algorithm: "git-sha1",
    value: sha.toLowerCase(),
  });
}

export const buildAssetRef = (buildId: string): AssetRef =>
  softwareAssetRef("build", buildId);

export function releaseAssetRef(
  tag: string,
  digest: string,
  digestAlgorithm: string,
): AssetRef {
  return softwareAssetRef("release", tag, {
    algorithm: digestAlgorithm,
    value: normalizeHex64(digest),
  });
}

export async function resolveSoftwareActors(
  resolver: ActorResolver,
  slots: readonly SoftwareActorSlot[],
  chainId?: number,
): Promise<ResolvedSoftwareActors> {
  const issues: ProjectionIssue[] = [];
  const actorRefs = new Map<string, ActorRef>();
  const byField = new Map<string, ActorRef>();
  for (const slot of slots) {
    const res = await resolver.resolveActor(SOFTWARE_SOURCE, slot.raw, { chainId });
    if (res.status === "RESOLVED" && res.actorRef) {
      const key = res.actorRef.externalReferences.map(refKey).sort().join("|");
      if (!actorRefs.has(key)) actorRefs.set(key, res.actorRef);
      byField.set(slot.field, res.actorRef);
    } else if (res.status === "AMBIGUOUS") {
      issues.push({ code: "AMBIGUOUS_SOURCE", field: slot.field, message: slot.raw });
    } else {
      issues.push({ code: "ACTOR_UNRESOLVED", field: slot.field, message: slot.raw });
    }
  }
  return { actorRefs: [...actorRefs.values()], byField, issues };
}

export function softwareEvidenceRef(
  type: "document" | "signature",
  hash: string,
  issuer: ActorRef,
  uri?: string,
): EvidenceRef {
  return EvidenceRefSchema.parse({
    type,
    hash: normalizeHex64(hash),
    issuer,
    ...(uri ? { uri } : {}),
  });
}

export function finalizeSoftwareProjection(args: {
  input: unknown;
  sourceId: string;
  seq: number;
  stepType: string;
  subjectRefs: AssetRef[];
  actorRefs: ActorRef[];
  issues: ProjectionIssue[];
  domainData: Record<string, unknown>;
  workflowRef?: WorkflowRef;
}): ProcessEventProjection {
  const status = args.issues.some((i) => i.code === "AMBIGUOUS_SOURCE")
    ? "AMBIGUOUS"
    : args.issues.length > 0
      ? "PARTIAL"
      : "SUPPORTED";
  return {
    projectionVersion: "process-event-projection/1",
    sourceEvent: softwareSourceEvent(args.input, args.sourceId, args.seq),
    interpretation: {
      ...(args.workflowRef ? { workflowRef: args.workflowRef } : {}),
      stepType: args.stepType,
      subjectRefs: args.subjectRefs,
      actorRefs: args.actorRefs,
      domainData: args.domainData,
    },
    mapping: {
      adapter: SOFTWARE_ADAPTER_ID,
      version: SOFTWARE_ADAPTER_VERSION,
      status,
      issues: args.issues,
    },
  };
}
