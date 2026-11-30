/**
 * SLICE-245-4 (EPIC-245, D-245-Q5): workflows barrel + built-in
 * registrations. Importing this module registers the code-shipped
 * definitions — idempotent (identical content re-registers cleanly).
 */
export * from "./registry";
export * from "./supply-chain.v1";

import { registerDefinition } from "./registry";
import { SUPPLY_CHAIN_V1 } from "./supply-chain.v1";

registerDefinition(SUPPLY_CHAIN_V1);
