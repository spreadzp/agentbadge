/**
 * SLICE-245-6 (EPIC-245): executor registry — stepType → ExecutorPort.
 *
 * `system.*` stepTypes resolve to built-ins (steps/ barrel registers
 * them on import); domain adapters register their own (245-7:
 * supply-chain.*). An unregistered stepType resolves undefined —
 * dispatch denies fail-closed (EXECUTOR_UNRESOLVED), never a skip.
 */
import type { ExecutorPort } from "./ports";

const _byType = new Map<string, ExecutorPort>();

/**
 * registerExecutor — one port may serve several stepTypes. Same
 * stepType re-registered with a DIFFERENT port is a config bug —
 * throws (fail-closed, like VERSION_CONFLICT in workflows/).
 */
export function registerExecutor(executor: ExecutorPort): void {
  for (const t of executor.stepTypes) {
    const prev = _byType.get(t);
    if (prev && prev !== executor) {
      throw new Error(
        `EXECUTOR_CONFLICT: stepType "${t}" already registered`,
      );
    }
    _byType.set(t, executor);
  }
}

export function resolveExecutor(stepType: string): ExecutorPort | undefined {
  return _byType.get(stepType);
}

/** Test seam — the registry is process-global, like workflows/;
 *  callable only outside production (R2 M-7). */
export function resetExecutorsForTests(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("resetExecutorsForTests is a test seam (R2 M-7)");
  }
  _byType.clear();
}
