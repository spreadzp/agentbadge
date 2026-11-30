/**
 * SLICE-245-4 (EPIC-245, D-245-Q5): workflows barrel + built-in
 * registrations. Importing this module registers the code-shipped
 * definitions — idempotent (identical content re-registers cleanly).
 */
export * from "./registry";
// supply-chain.v1 self-registers the canonical 1-hop def at import.
export * from "./supply-chain.v1";
