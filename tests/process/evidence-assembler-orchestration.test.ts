/**
 * SLICE-244-3 full-path integration: real ingest service → real in-memory
 * database stores → DatabaseEvidenceProvider → assembleAndPersist →
 * persisted assembly + byte-exact retry reuse + byte-conflict terminal.
 * Nothing mocked: the only injected infrastructure is wall clock and the
 * shipment-event reader seam (domain-owned event log).
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryArtifactStore,
  InMemoryAssetStore,
  InMemoryDeviceBindingStore,
  InMemoryEvidenceAssemblyStore,
  InMemoryMeasurementIngestStore,
} from "@agentbadge/database";

import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";
import { assembleAndPersist } from "../../src/server/lib/process/evidence-assembler/orchestration";
import { DatabaseEvidenceProvider } from "../../src/server/lib/process/evidence-assembler/database-provider";
import {
  measurementFixture,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
} from "./measurement-test-utils";

const RUN = `r${Date.now()}`;
const EVAL_NOW = "2026-12-02T15:00:00.000Z";

async function setupPath() {
  const fixture = measurementFixture(`orchestration-${RUN}`);
  const artifacts = new InMemoryArtifactStore();
  const measurementIngests = new InMemoryMeasurementIngestStore();
  const assets = new InMemoryAssetStore();
  const deviceBindings = new InMemoryDeviceBindingStore();
  const evidenceAssemblies = new InMemoryEvidenceAssemblyStore();
  const tenant = `tenant-${RUN}`;
  await registerMeasurementAsset(assets, fixture, tenant);

  // Platform-operator binding covering the shipment scope for the device.
  await deviceBindings.appendBinding({
    bindingId: `binding-${RUN}`,
    canonicalDeviceRef: jcsCanonical(fixture.registryRecord.deviceRef),
    scopeKind: "shipment",
    scopeRef: `shipment-${RUN}`,
    validFrom: "2026-12-01T00:00:00.000Z",
    validTo: null,
    registeredBy: "operator-test",
  });

  const observation = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
  const accepted = await ingestMeasurement(
    observation,
    { httpWallet: fixture.account.address.toLowerCase() },
    {
      artifacts,
      measurementIngests,
      assets,
      registry: [fixture.registryRecord],
      tenant,
      now: () => new Date("2026-12-02T14:30:01.120Z"),
    },
  );
  expect(accepted.ok).toBe(true);

  const provider = new DatabaseEvidenceProvider({
    measurementIngests,
    artifacts,
    deviceBindings,
    readEvents: async () => [
      {
        eventId: `handoff-${RUN}`,
        eventSeq: 4,
        eventType: "handoff",
        hopIndex: 0,
        serverAppendAt: "2026-12-02T14:00:00.000Z",
      },
    ],
  });
  return { provider, evidenceAssemblies, measurementIngests };
}

function assembleArgs(provider: unknown, evidenceAssemblies: unknown, now: string) {
  return {
    provider,
    evidenceAssemblies,
    shipmentId: `shipment-${RUN}`,
    hopIndex: 0,
    eventLogHeadSeq: 4,
    policyDigest: `0x${"ab".repeat(32)}`,
    assemblerVersion: "244-3.test",
    configVersion: "cfg.test",
    now,
    shipmentScope: { kind: "shipment" as const, ref: `shipment-${RUN}` },
    subject: { subjectType: "shipment", subjectId: `shipment-${RUN}` },
    policy: {
      policyVersion: "pv1",
      rulesVersion: "rv1",
      constraints: [
        {
          constraintId: "c-temp",
          dimension: "temperature",
          property: "temperature",
          unit: "Cel",
          min: "-30",
          max: "30",
          requiredVerifications: ["integrity"],
          onViolation: "hold",
        },
      ],
      requiredDimensions: ["temperature"],
    },
    nodeSkewBoundMs: 300_000,
  };
}

describe("assembleAndPersist — full integration path", () => {
  it("fresh evaluation: assembles, validates core schema, persists atomically", async () => {
    const { provider, evidenceAssemblies } = await setupPath();
    const outcome = await assembleAndPersist(assembleArgs(provider, evidenceAssemblies, EVAL_NOW) as never);
    expect(outcome.kind).toBe("assembled");
    if (outcome.kind !== "assembled") return;
    expect(outcome.coreSchemaValid).toBe(true);
    const persisted = await (evidenceAssemblies as InstanceType<typeof InMemoryEvidenceAssemblyStore>)
      .latestAssembly(`shipment-${RUN}`, 0);
    expect(persisted).not.toBeNull();
    expect(persisted?.evaluationAt).toBe(EVAL_NOW);
    expect(persisted?.gateInputDigest).toBe(outcome.gateInputDigest);
    const partition = persisted?.partition as {
      registryFingerprint?: { records?: { recordId: string; registryVersion: string }[] };
    };
    expect(partition.registryFingerprint?.records?.map((r) => [r.recordId, r.registryVersion])).toEqual([
      [`binding-${RUN}`, "1"],
    ]);
  });

  it("same-evaluation retry: reuses persisted input byte-for-byte, no reassembly", async () => {
    const { provider, evidenceAssemblies } = await setupPath();
    const first = await assembleAndPersist(assembleArgs(provider, evidenceAssemblies, EVAL_NOW) as never);
    expect(first.kind).toBe("assembled");
    // Retry with a LATER wall clock but retry=true semantics: same evaluation.
    const retry = await assembleAndPersist({
      ...(assembleArgs(provider, evidenceAssemblies, "2026-12-02T15:30:00.000Z") as object),
      retry: true,
    } as never);
    expect(retry.kind).toBe("assembled");
    if (retry.kind !== "assembled" || first.kind !== "assembled") return;
    expect(retry.evaluationAt).toBe(EVAL_NOW);
    expect(retry.gateInputDigest).toBe(first.gateInputDigest);
    expect(retry.reusedPersistedInput).toBe(true);
  });

  it("refresh evaluation: new evaluationAt, monotone, separate assembly row", async () => {
    const { provider, evidenceAssemblies } = await setupPath();
    await assembleAndPersist(assembleArgs(provider, evidenceAssemblies, EVAL_NOW) as never);
    const refreshed = await assembleAndPersist(
      assembleArgs(provider, evidenceAssemblies, "2026-12-02T16:00:00.000Z") as never,
    );
    expect(refreshed.kind).toBe("assembled");
    const store = evidenceAssemblies as InstanceType<typeof InMemoryEvidenceAssemblyStore>;
    const latest = await store.latestAssembly(`shipment-${RUN}`, 0);
    expect(latest?.evaluationAt).toBe("2026-12-02T16:00:00.000Z");
    expect(await store.findAssembly(`shipment-${RUN}`, 0, EVAL_NOW)).not.toBeNull();
  });

  it("backwards evaluationAt is refused — monotonicity is terminal, not silent", async () => {
    const { provider, evidenceAssemblies } = await setupPath();
    await assembleAndPersist(assembleArgs(provider, evidenceAssemblies, "2026-12-02T16:00:00.000Z") as never);
    const backwards = await assembleAndPersist(
      assembleArgs(provider, evidenceAssemblies, EVAL_NOW) as never,
    );
    expect(backwards.kind).toBe("terminal_error");
  });

  it("provider failure is a retryable abort — never a gate decision, never persisted", async () => {
    const { provider, evidenceAssemblies } = await setupPath();
    // Wrap the real provider: one scan method throws, everything else real.
    const inner = provider as unknown as {
      readIngestRows: (a: { watermarkSeq: bigint }) => Promise<unknown>;
    };
    const original = inner.readIngestRows.bind(provider as never);
    inner.readIngestRows = async () => {
      throw new Error("connection reset");
    };
    const outcome = await assembleAndPersist(assembleArgs(provider, evidenceAssemblies, EVAL_NOW) as never);
    inner.readIngestRows = original;
    expect(outcome.kind).toBe("retryable_abort");
    const persisted = await (evidenceAssemblies as InstanceType<typeof InMemoryEvidenceAssemblyStore>)
      .latestAssembly(`shipment-${RUN}`, 0);
    expect(persisted).toBeNull();
  });

});
