/**
 * EPIC-260 / SLICE-260-3+5 — rework assignment (D-260-5/20, G25).
 *
 * REVIEW (post-CHANGES_REQUESTED) → new provider session +
 * REVIEW→RUNNING — same execution, new iteration, new expected
 * snapshot; never a new hop and never a new payout.
 *
 * S5: the rework budget lives on the TaskEstimate. The coder's used
 * rounds = provider sessions beyond the initial launch; exceeding
 * `includedReworkIterations` parks the execution at
 * HOLD_FOR_OPERATOR — the operator resolves (new estimate version
 * or cancel). Nothing launches, nothing auto-extends.
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoExecutionRow,
  ProcessDemoSessionRow,
} from "@agentbadge/database";

import { transitionExecution } from "./lifecycle";
import { adapterOf, buildTaskSpec } from "./orchestrate";
import type { ReworkExecutionInput } from "./orchestrate-contracts";
import {
  conflict,
  notFound,
  nowOf,
  type ProcessDemoDeps,
} from "./service";

export interface ReworkResult {
  execution: ProcessDemoExecutionRow;
  session: ProcessDemoSessionRow | null;
  /** true when the estimate's includedReworkIterations was consumed —
   *  the execution parked at HOLD_FOR_OPERATOR instead of launching
   *  another round (G25; never an infinite loop, never auto-budget). */
  reworkLimited?: boolean;
}

export async function reworkExecution(
  executionId: string,
  input: ReworkExecutionInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ReworkResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (exec.state !== "REVIEW") {
    throw conflict(
      `execution ${executionId} is ${exec.state} — rework is from REVIEW after CHANGES_REQUESTED`,
      "REWORK_STATE",
    );
  }
  // G25: rework budget lives on the task estimate. The coder's used
  // rounds = provider sessions beyond the initial launch. Exceeding
  // the included count parks the execution at HOLD_FOR_OPERATOR —
  // the operator resolves (new estimate version or cancel); nothing
  // launches, nothing auto-extends.
  if (exec.role === "coder") {
    const estimate = await deps.stores.taskEstimates.latestByTask(
      exec.taskId,
    );
    if (estimate) {
      const sessions =
        await deps.stores.sessions.listByExecution(executionId);
      const used = Math.max(0, sessions.length - 1);
      if (used >= estimate.includedReworkIterations) {
        const held = await transitionExecution(
          executionId,
          "HOLD_FOR_OPERATOR",
          deps,
          operator,
          `rework limit reached: ${used}/${estimate.includedReworkIterations} included iterations (estimate v${estimate.version})`,
        );
        return { execution: held, session: null, reworkLimited: true };
      }
    }
  }
  const adapter = adapterOf(exec, deps);
  const priorSnapshots = await deps.stores.snapshots.listByExecution(
    executionId,
  );
  const prior = priorSnapshots.at(-1);
  const spec = await buildTaskSpec(exec, deps, {}, {
    iteration: priorSnapshots.length + 1,
    ...(prior
      ? { priorPrNumber: prior.prNumber, priorHeadSha: prior.headSha }
      : {}),
  });

  // Provider must accept the rework BEFORE the state moves — a
  // failed start leaves the execution in REVIEW (operator retries).
  const started = await adapter.start(spec);

  const iteration =
    (await deps.stores.sessions.listByExecution(executionId)).length + 1;
  const session = await deps.stores.sessions.create({
    id: randomUUID(),
    executionId,
    iteration,
    provider: exec.provider,
    sessionRef: started.sessionRef,
    status: started.status,
    spec: spec as unknown as JsonValue,
    startedAtMs: nowOf(deps),
    payload: { reworkOf: prior?.id ?? null } as JsonValue,
  });
  if (!session) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw conflict("session create raced a dedupe key");
  }
  let row: ProcessDemoExecutionRow;
  try {
    row = await transitionExecution(
      executionId,
      "RUNNING",
      deps,
      operator,
      `rework assignment: ${input.reason}`,
    );
  } catch (err) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw err;
  }
  return { execution: row, session };
}
