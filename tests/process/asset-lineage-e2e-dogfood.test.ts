/**
 * SLICE-239-5: asset-lineage e2e dogfood contract —
 * `scripts/asset-lineage-e2e-dogfood.ts` driven as a real subprocess in
 * --local mode (in-memory DB + mock anchor send; no chain writes).
 *
 * AC coverage:
 *   - full path green: batch → custody events → split 400→250+150 →
 *     lineage tree → child custody commitments → anchored
 *   - lineage rebuild bit-stable (read twice, byte-identical)
 *   - public lineage projection shows parent → children with quantities
 *   - report carries txHash/commitment artifacts for the article bridge
 *   - no env secrets leak into stdout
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
  const r = spawnSync("bun", ["scripts/asset-lineage-e2e-dogfood.ts", ...args], {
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

describe("asset-lineage-e2e-dogfood --local", () => {
  it("runs the full split→lineage→commitment→anchor path and exits 0", () => {
    const shipmentId = `devin-test-239-vitest-${Date.now()}`;
    const r = runE2e(["--local", `--shipment-id=${shipmentId}`]);
    expect(r.status, `stderr: ${r.stderr.slice(-1200)}`).toBe(0);

    const out = parseReport(r.stdout);
    expect(out.mode).toBe("local-mock-anchor");
    expect(out.testDataMarker).toBe("DEVIN-TEST");
    expect(out.shipmentId).toBe(shipmentId);

    // Split conservation: 400kg parent → 250 + 150 children, one op ref.
    const split = out.split as Record<string, unknown>;
    expect(split.parentQuantity).toBe("400");
    const children = split.children as Array<{ quantity: string; unit: string }>;
    expect(children).toHaveLength(2);
    const total = children.reduce((acc, c) => acc + Number(c.quantity), 0);
    expect(total).toBe(400);
    for (const c of children) expect(c.unit).toBe("kg");
    expect(split.relationshipCount).toBe(2);

    // Lineage: rebuild bit-stable; public projection carries both children
    // with edge quantities (the replay/showcase block).
    const lineage = out.lineage as Record<string, unknown>;
    expect(lineage.rebuildBitStable).toBe(true);
    const pub = lineage.public as {
      root: { children: Array<{ quantity: string | null; child?: unknown; assetRef: unknown }> };
      truncated: boolean;
    };
    expect(pub.truncated).toBe(false);
    expect(pub.root.children).toHaveLength(2);
    const quantities = pub.root.children.map((c) => c.quantity).sort();
    expect(quantities).toEqual(["150", "250"]);

    // Commitments: one per child, anchored with txHash + artifact file.
    const commitments = out.commitments as Array<Record<string, unknown>>;
    expect(commitments).toHaveLength(2);
    for (const c of commitments) {
      expect(c.commitmentId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.artifactHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.memoId).toMatch(/^0x[0-9a-f]{64}$/);
      const artifactPath = join(ROOT, c.artifactPath as string);
      expect(existsSync(artifactPath), `missing ${artifactPath}`).toBe(true);
      const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
        commitmentId: { value: string };
        verificationResult: string;
      };
      expect(artifact.commitmentId.value).toBe(c.commitmentId);
      expect(artifact.verificationResult).toBe("ACCEPTED");
    }
  });

  it("emits no secrets — output stays redactable", () => {
    const r = runE2e(["--local"]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/PRIVATE_KEY|ARC_OPS_KEY|ARC_VERDICT/i);
  });

  it("rejects shipment ids without the DEVIN-TEST marker", () => {
    const r = runE2e(["--local", "--shipment-id=prod-looking-batch-1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/devin-test-239-/);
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
