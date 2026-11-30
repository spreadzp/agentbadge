/**
 * SLICE-245-6 (EPIC-245): system-step barrel + built-in registration.
 * Importing this module registers system.* executors — idempotent
 * (registerExecutor throws only on a DIFFERENT port per stepType).
 */
export * from "./wait";
export * from "./timeout";
export * from "./notify";
export * from "./gate";

import { registerExecutor } from "../executors";
import { waitExecutor } from "./wait";
import { timeoutExecutor } from "./timeout";
import { notifyExecutor } from "./notify";
import { gateExecutor } from "./gate";

registerExecutor(waitExecutor);
registerExecutor(timeoutExecutor);
registerExecutor(notifyExecutor);
registerExecutor(gateExecutor);
