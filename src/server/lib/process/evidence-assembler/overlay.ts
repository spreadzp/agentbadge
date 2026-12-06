/**
 * SLICE-244-3 §6 (R3-15, A4, A6): revocation overlay — hybrid model.
 * Ingest-time facts stay immutable; the overlay applies evaluation-time
 * registry state as-of the manifest registryVersion. Compromise/decommission
 * windows match against server receivedAt ONLY — never observedAt (A4),
 * because observedAt is attacker-influenced device time while receivedAt is
 * the server's own clock. Decommission is non-retroactive by construction:
 * rows received before effectiveFrom keep their proof power.
 */
import type { RegistrySnapshotRevocation } from "./provider";

export function revocationDowngrades(args: {
  revocations: readonly RegistrySnapshotRevocation[];
  canonicalDeviceRef: string;
  receivedAt: string;
}): boolean {
  const receivedMs = Date.parse(args.receivedAt);
  for (const rev of args.revocations) {
    if (rev.canonicalDeviceRef !== args.canonicalDeviceRef) continue;
    const from = Date.parse(rev.effectiveFrom);
    const to = rev.effectiveTo === null ? null : Date.parse(rev.effectiveTo);
    if (receivedMs >= from && (to === null || receivedMs < to)) return true;
  }
  return false;
}
