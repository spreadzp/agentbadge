/**
 * SLICE-244-3b registrar seam: binding writes exist ONLY through the
 * platform-operator path. There is intentionally no participant
 * self-registration code path — no HTTP route, no service method callable
 * with participant identity. The operator credential is a config-gated
 * shared token in v1; dual control / hash-chained audit is production
 * hardening (EPIC-244 checklist 244-9) and the append-only persistence
 * model already accommodates it.
 */
import type {
  DeviceBindingInsert,
  DeviceBindingRecord,
  DeviceBindingStore,
} from "@agentbadge/database";

export class RegistrarAuthorizationError extends Error {
  constructor() {
    super("binding registry writes require the platform-operator registrar credential");
    this.name = "RegistrarAuthorizationError";
  }
}

export interface RegistrarDeps {
  bindings: DeviceBindingStore;
  /** Config-gated operator token. When absent/empty the registry is
   *  read-only: every write is refused regardless of presented credential. */
  operatorToken?: string;
}

export async function appendBindingAsOperator(
  deps: RegistrarDeps,
  presentedToken: string | undefined,
  input: DeviceBindingInsert,
): Promise<DeviceBindingRecord> {
  if (
    !deps.operatorToken ||
    deps.operatorToken.length === 0 ||
    presentedToken !== deps.operatorToken
  ) {
    throw new RegistrarAuthorizationError();
  }
  return deps.bindings.appendBinding({
    ...input,
    registeredBy: input.registeredBy || "platform-operator",
  });
}
