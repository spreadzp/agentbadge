/**
 * SLICE-240-5: measurement + asset-lineage e2e dogfood contract —
 * `scripts/measurement-lineage-e2e-dogfood.ts` driven as a real subprocess in
 * --local mode (in-memory DB/stores + ephemeral device key + mock anchor send;
 * no chain writes, no secret key material).
 *
 * AC coverage:
 *   - signed synthetic temperature series → strict ingest → evidence →
 *     custody commitment/projection → anchored commitment report
 *   - strict sequence/prevHash chain across parent + split-child measurements
 *   - measurement evidence refs enter handoff/commitment evidence sets
 *   - report exposes observedAt, exact decimal value/unit, sequence, digest,
 *     assessedTrustLevel, verification status and artifact endpoint link
 *   - test device/data explicitly synthetic; no real-sensor claim
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function runE2e(
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bun", ["scripts/measurement-lineage-e2e-dogfood.ts", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function parseReport(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split("\n").at(-1);
  if (!line) throw new Error(`empty stdout: ${stdout.slice(-400)}`);
  return JSON.parse(line) as Record<string, unknown>;
}

interface MeasurementEntry {
  shipmentId: string;
  sequenceNumber: number;
  previousRecordHash?: string;
  observedAt: string;
  value: string;
  unit: string;
  ingestId: string;
  artifactDigest: string;
  artifactUri: string;
  declaredTrustLevel: string;
  assessedTrustLevel: string;
  verificationStatus: string;
  evidenceRebuildBitStable: boolean;
  assetRef: {
    assetType: string;
    domain: string;
    externalReferences: Array<{ namespace: string; referenceType: string; value: string }>;
  };
  canonicalEvidenceRef: {
    type: string;
    hash: string;
    issuer: { type: string };
    uri?: string;
  };
  econEvidenceRef: {
    type: string;
    hash: string;
    issuer: { address: string; type: string; label?: string };
    uri?: string;
  };
}

describe("measurement-lineage-e2e-dogfood --local", () => {
  it("runs the signed measurement → ingest → evidence → commitment → anchor path", () => {
    const shipmentId = `devin-test-240-vitest-${Date.now()}`;
    const r = runE2e(["--local", `--shipment-id=${shipmentId}`]);
    expect(r.status, `stderr: ${r.stderr.slice(-1600)}`).toBe(0);

    const out = parseReport(r.stdout);
    expect(out.mode).toBe("local-mock-anchor-measurement");
    expect(out.testDataMarker).toBe("DEVIN-TEST");
    expect(out.shipmentId).toBe(shipmentId);

    const measurements = out.measurements as {
      synthetic: boolean;
      realSensorClaim: boolean;
      evidenceRebuildBitStable: boolean;
      device: { serial: string; ephemeralLocalKey: boolean };
      stream: { startSequence: number; endSequence: number };
      entries: MeasurementEntry[];
    };
    expect(measurements.synthetic).toBe(true);
    expect(measurements.realSensorClaim).toBe(false);
    expect(measurements.device.serial).toBe("devin-test-240-synthetic-temp-01");
    expect(measurements.device.ephemeralLocalKey).toBe(true);
    expect(measurements.evidenceRebuildBitStable).toBe(true);
    expect(measurements.stream).toMatchObject({ startSequence: 1, endSequence: 5 });
    expect(measurements.entries).toHaveLength(5);

    const entries = measurements.entries;
    expect(entries.map((e) => e.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(entries.map((e) => e.value)).toEqual(["-2.500", "-2.400", "-2.375", "-1.900", "-1.875"]);
    for (const [index, entry] of entries.entries()) {
      expect(entry.unit).toBe("Cel");
      expect(entry.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      // EPIC-244 A2: observation timestamps are honest generation times near now.
      expect(Math.abs(Date.now() - Date.parse(entry.observedAt))).toBeLessThan(60_000);
      expect(entry.ingestId).toMatch(/^mi_/);
      expect(entry.artifactDigest).toMatch(/^0x[0-9a-f]{64}$/);
      expect(entry.artifactUri).toContain(`/api/v1/artifacts/${entry.artifactDigest}`);
      expect(entry.declaredTrustLevel).toBe("DECLARED");
      expect(entry.assessedTrustLevel).toBe("SIGNED_DEVICE");
      expect(entry.evidenceRebuildBitStable).toBe(true);
      expect(entry.canonicalEvidenceRef.type).toBe("temperature");
      expect(entry.canonicalEvidenceRef.hash).toBe(entry.artifactDigest);
      expect(entry.canonicalEvidenceRef.issuer.type).toBe("DEVICE");
      expect(entry.canonicalEvidenceRef.uri).toBe(entry.artifactUri);
      expect(entry.econEvidenceRef.type).toBe("temperature");
      expect(entry.econEvidenceRef.hash).toBe(entry.artifactDigest);
      expect(entry.econEvidenceRef.issuer.type).toBe("device");
      expect(entry.econEvidenceRef.issuer.label).toContain("DEVIN-TEST");
      if (index === 0) {
        expect(entry.previousRecordHash).toBeUndefined();
        expect(entry.verificationStatus).toBe("artifact-reread-pass");
      } else {
        expect(entry.previousRecordHash).toBe(entries[index - 1]!.artifactDigest);
        expect(entry.verificationStatus).toBe("artifact-reread-pass; commitment-evidence-included");
      }
    }

    // Strict asset binding: one measurement on the parent batch, then two on
    // each split child. The external ref is the shipment id — not a fuzzy or
    // implicitly created measurement asset identity.
    const shipmentOf = (entry: MeasurementEntry) =>
      entry.assetRef.externalReferences.find((ref) => ref.referenceType === "shipment")?.value;
    expect(shipmentOf(entries[0]!)).toBe(shipmentId);
    expect(shipmentOf(entries[1]!)).toBe(`${shipmentId}-split-a`);
    expect(shipmentOf(entries[2]!)).toBe(`${shipmentId}-split-a`);
    expect(shipmentOf(entries[3]!)).toBe(`${shipmentId}-split-b`);
    expect(shipmentOf(entries[4]!)).toBe(`${shipmentId}-split-b`);
    for (const entry of entries) {
      expect(entry.assetRef.assetType).toBe("physical.batch");
      expect(entry.assetRef.domain).toBe("supply-chain");
    }

    // Commitments: one per child, anchored with txHash + artifact file. The
    // script itself verifies measurement hashes are in handoff evidence and
    // commitment evidenceRoot matches the exact handoff evidence set.
    const commitments = out.commitments as Array<Record<string, unknown>>;
    expect(commitments).toHaveLength(2);
    for (const c of commitments) {
      expect(c.commitmentId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.artifactHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      const artifactPath = join(ROOT, c.artifactPath as string);
      expect(existsSync(artifactPath), `missing ${artifactPath}`).toBe(true);
      const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
        commitmentId: { value: string };
        verificationResult: string;
        evidenceRoot: { value: string };
      };
      expect(artifact.commitmentId.value).toBe(c.commitmentId);
      expect(artifact.verificationResult).toBe("ACCEPTED");
      expect(artifact.evidenceRoot.value).toMatch(/^0x[0-9a-f]{64}$/);
    }

    const reportPath = join(ROOT, out.reportPath as string);
    expect(existsSync(reportPath)).toBe(true);
    const persisted = JSON.parse(readFileSync(reportPath, "utf8")) as typeof out;
    expect((persisted.measurements as typeof measurements).entries).toHaveLength(5);
  });

  it("emits no secrets — output stays redactable", () => {
    const r = runE2e(["--local"]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/PRIVATE_KEY|ARC_OPS_KEY|ARC_VERDICT|DEVIN_TEST_MEASUREMENT_DEVICE_KEY/i);
    expect(r.stderr).not.toMatch(/PRIVATE_KEY|ARC_OPS_KEY|ARC_VERDICT|DEVIN_TEST_MEASUREMENT_DEVICE_KEY/i);
  });

  it("rejects shipment ids without the DEVIN-TEST marker", () => {
    const r = runE2e(["--local", "--shipment-id=prod-looking-batch-1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/devin-test-240-/);
  });

  it("refuses ambiguous or missing mode selection", () => {
    expect(runE2e([]).status).toBe(1);
    expect(runE2e(["--local", "--live", "--yes"]).status).toBe(1);
  });

  it("--live without --yes refuses before touching keys or chain", () => {
    const r = runE2e(["--live"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--yes/);
  });
});
