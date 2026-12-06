/** SLICE-244-3b registrar seam: operator-only writes, no participant path. */
import { describe, expect, it } from "vitest";
import { InMemoryDeviceBindingStore } from "@agentbadge/database";

import {
  appendBindingAsOperator,
  RegistrarAuthorizationError,
} from "../../src/server/lib/process/measurement/device-binding-registry";

const baseInput = {
  bindingId: "b_test",
  canonicalDeviceRef: JSON.stringify({ type: "DEVICE", externalReferences: [] }),
  scopeKind: "shipment" as const,
  scopeRef: "shipment-1",
  validFrom: "2026-12-01T00:00:00.000Z",
  validTo: null,
  registeredBy: "",
  reason: null,
};

describe("registrar seam", () => {
  it("writes succeed only with the configured operator credential", async () => {
    const bindings = new InMemoryDeviceBindingStore();
    const deps = { bindings, operatorToken: "op-secret" };
    const record = await appendBindingAsOperator(deps, "op-secret", baseInput);
    expect(record.registeredBy).toBe("platform-operator");
    await expect(appendBindingAsOperator(deps, "wrong", { ...baseInput, bindingId: "b_2" }))
      .rejects.toBeInstanceOf(RegistrarAuthorizationError);
    await expect(appendBindingAsOperator(deps, undefined, { ...baseInput, bindingId: "b_3" }))
      .rejects.toBeInstanceOf(RegistrarAuthorizationError);
  });

  it("absent operator config makes the registry read-only for everyone", async () => {
    const bindings = new InMemoryDeviceBindingStore();
    await expect(
      appendBindingAsOperator({ bindings }, "anything", baseInput),
    ).rejects.toBeInstanceOf(RegistrarAuthorizationError);
  });

  it("no participant self-registration route exists in the HTTP surface", async () => {
    // Structural check: the API surface must not expose any binding-write
    // route. Participant identity is never accepted as a registrar.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const routesDir = path.resolve(__dirname, "../../src/server/routes");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts")) {
          const text = fs.readFileSync(full, "utf8");
          if (/appendBinding|device-binding-registry/.test(text)) offenders.push(full);
        }
      }
    };
    walk(routesDir);
    expect(offenders).toEqual([]);
  });
});
