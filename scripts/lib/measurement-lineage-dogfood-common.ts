/** Shared console/digest helpers for the SLICE-240-5 dogfood script. */
import { keccak256, toBytes } from "viem";
import { canonicalJson } from "../../src/server/lib/eaas/verdict";

export const log = (msg: string) => console.error(`[measurement-lineage-e2e] ${msg}`);

export const fail = (msg: string): never => {
  console.error(`[measurement-lineage-e2e] FATAL ${msg}`);
  process.exit(1);
};

export const digestJson = (value: unknown) => keccak256(toBytes(canonicalJson(value)));
