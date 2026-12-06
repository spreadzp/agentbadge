/**
 * SLICE-240-5: version-controlled device registry entries.
 *
 * Kept separate from device-trust.ts so registry growth does not dilute the
 * trust-policy validation module. Entries are config facts, never secrets.
 */
import type { DeviceTrustRecord } from "./device-trust";

export const DEVICE_REGISTRY: readonly DeviceTrustRecord[] = [
  {
    deviceClass: "devin-test-synthetic-sensor",
    // Synthetic dogfood devices submit immediately; they are not a
    // store-and-forward class and therefore get the strict forward-skew-sized
    // backward bound rather than a permissive hidden default.
    maxBackwardSkewMs: 5 * 60 * 1000,
    deviceRef: {
      type: "DEVICE",
      externalReferences: [
        {
          namespace: "eip155:5042002",
          referenceType: "address",
          value: "0x4FA799165bc11E0571829C6fDfc290d9c7425f45",
        },
        {
          namespace: "agentbadge:supply-chain",
          referenceType: "serial",
          value: "devin-test-240-synthetic-temp-01",
        },
      ],
    },
    note:
      "DEVIN-TEST synthetic measurement device for SLICE-240-5 dogfood only; " +
      "not real hardware and not evidence of physical-sensor provenance.",
  },
];
