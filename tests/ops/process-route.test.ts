/**
 * SLICE-245-4 — GET /api/v1/process/:id ops read-route:
 * feature gate (off → 404), operatorAuth 401, 404 unknown id,
 * 200 with status + journal tail. No mutations exist.
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";

import { createProcessOpsRoutes } from "../../src/server/routes/ops/process";
import { startProcess } from "../../src/server/lib/process-runtime/instance.js";
import {
  getDefinition,
  registerDefinition,
} from "../../src/server/lib/process-runtime/workflows/registry.js";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const WF = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.a", dependsOn: [], policyRefs: [] },
  ],
};

async function app(enabled: boolean) {
  const journal = new InMemoryJournalStore();
  const opStore = createMemoryOperatorStore();
  const { key } = await seedOperator(opStore, "Reader", ["read"]);
  registerDefinition(WF);
  return {
    routes: createProcessOpsRoutes({
      journal,
      operatorStore: opStore,
      enabled: () => enabled,
    }),
    journal,
    opKey: key,
  };
}

describe("GET /api/v1/process/:id", () => {
  it("404 when PROCESS_RUNTIME_ENABLED is off — before any auth", async () => {
    const { routes } = await app(false);
    const res = await routes.request("/api/v1/process/proc:1");
    expect(res.status).toBe(404);
  });

  it("401 without an operator credential", async () => {
    const { routes } = await app(true);
    const res = await routes.request("/api/v1/process/proc:1");
    expect(res.status).toBe(401);
  });

  it("404 for an unknown instance id (authenticated)", async () => {
    const { routes, opKey } = await app(true);
    const res = await routes.request("/api/v1/process/proc:ghost", {
      headers: { "X-Admin-Key": opKey },
    });
    expect(res.status).toBe(404);
  });

  it("200 — status, currentSteps, journal tail", async () => {
    const { routes, journal, opKey } = await app(true);
    await startProcess(
      {
        workflowId: "test-wf",
        version: "1.0.0",
        initiator: {
          type: "AI_AGENT",
          externalReferences: [
            { namespace: "test:agents", referenceType: "id", value: "a" },
          ],
        },
        processInstanceId: "proc:r1",
      },
      {
        journal,
        resolveWorkflow: getDefinition,
        authorizeStart: () => ({ ok: true }),
        resolveStartVersion: () => undefined,
      },
    );
    const res = await routes.request("/api/v1/process/proc:r1", {
      headers: { "X-Admin-Key": opKey },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      process: {
        id: string;
        status: string;
        currentSteps: string[];
        workflowId: string;
        version: string;
        definitionMissing: boolean;
      };
      journal: {
        commandId: string;
        stepId: string;
        kind: string;
        status: string;
        createdAt: string;
      }[];
    };
    expect(body.process.id).toBe("proc:r1");
    expect(body.process.status).toBe("ACTIVE");
    expect(body.process.currentSteps).toEqual(["a"]);
    expect(body.process.workflowId).toBe("test-wf");
    expect(body.process.definitionMissing).toBe(false);
    expect(body.journal).toHaveLength(1);
    expect(body.journal[0]?.kind).toBe("StartProcess");
    expect(body.journal[0]?.status).toBe("DONE");
  });
});
