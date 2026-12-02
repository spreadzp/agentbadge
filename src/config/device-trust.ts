/**
 * SLICE-240-1 (D-240-Q7/Q15): device trust registry v1.
 *
 * Version-controlled configuration of registered measurement devices —
 * NOT env, NOT secrets: these records shape interpretation of measurement
 * trust and need code review + git history. A future DB-backed registry
 * migrates the DATA, not the format.
 *
 * Key binding (D-240-Q15): every deviceRef MUST yield exactly one EVM
 * signing address — precisely one externalReference with
 *   namespace:      "eip155:<chainId>"
 *   referenceType:  "address"
 *   value:          0x-prefixed 40-hex EVM address
 * HTTP X-Wallet, the recovered HTTP signer and the recovered observation
 * signer must all equal this address at ingest time. If a deviceRef
 * cannot produce exactly one such address the registry entry is invalid
 * at boot/test — never runtime guesswork.
 *
 * NOTE: the process-contracts MeasurementObservation fixture uses
 * referenceType "wallet" — that fixture predates D-240-Q15 and is drift;
 * this registry implements the decision strictly ("address").
 */

export interface DeviceTrustCalibration {
  /** AssetRef-like pointer to the calibration certificate artifact. */
  readonly certificateRef: string;
  /** ISO date/datetime after which the calibration no longer counts. */
  readonly validTo: string;
  readonly body?: unknown;
}

export interface DeviceTrustVerification {
  readonly verifierRef: string;
  readonly evidenceRef: string;
  readonly validTo?: string;
}

export interface DeviceTrustRecord {
  /** ActorRef shape: type DEVICE + externalReferences (see key binding above). */
  readonly deviceRef: {
    readonly type: "DEVICE";
    readonly externalReferences: readonly {
      readonly namespace: string;
      readonly referenceType: string;
      readonly value: string;
    }[];
  };
  /** true when the key lives in a secure element (trust ladder input, 240-2). */
  readonly secureElement?: boolean;
  readonly calibrations?: readonly DeviceTrustCalibration[];
  readonly verifications?: readonly DeviceTrustVerification[];
  /** Wedge exit (D-240-Q4): re-registration lineage note when a device
   *  key/identity is replaced after a sequence wedge. */
  readonly replaces?: string;
  readonly note?: string;
}

/**
 * v1 registry — EMPTY by default: no production devices are registered yet.
 * Devices are added by reviewed commit when real hardware keys are provisioned
 * (dogfood devices land with SLICE-240-5). Tests inject their own registry
 * into the ingest service — never mutate this array at runtime.
 */
export const DEVICE_REGISTRY: readonly DeviceTrustRecord[] = [];

const EIP155_NAMESPACE_RE = /^eip155:\d+$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Derive the unique EVM signing address from a deviceRef (D-240-Q15).
 * Returns null when the ref does not carry EXACTLY ONE eip155 address
 * reference — callers treat null as "cannot bind", never guess.
 */
export function deriveDeviceSigningAddress(deviceRef: {
  externalReferences: readonly {
    namespace: string;
    referenceType: string;
    value: string;
  }[];
}): string | null {
  const hits = deviceRef.externalReferences.filter(
    (r) =>
      EIP155_NAMESPACE_RE.test(r.namespace) && r.referenceType === "address",
  );
  if (hits.length !== 1) return null;
  const value = hits[0]!.value;
  if (!EVM_ADDRESS_RE.test(value)) return null;
  return value.toLowerCase();
}

/** Order-independent reference-set key — array order in an ActorRef is not
 *  identity-significant for registry matching. */
export function deviceRefKey(deviceRef: {
  externalReferences: readonly {
    namespace: string;
    referenceType: string;
    value: string;
  }[];
}): string {
  return JSON.stringify(
    deviceRef.externalReferences
      .map((r) => {
        // EVM hex case is representation, not identity (EIP-55 checksum case
        // still denotes the same 20 bytes). Normalize only the registry key;
        // the artifact itself remains byte-immutable as submitted.
        const value =
          EIP155_NAMESPACE_RE.test(r.namespace) && r.referenceType === "address"
            ? r.value.toLowerCase()
            : r.value;
        return [r.namespace, r.referenceType, value];
      })
      .sort(),
  );
}

export interface DeviceRegistryValidationIssue {
  index: number;
  message: string;
}

/**
 * Boot/test guard — every entry must yield exactly one signing address,
 * addresses must be unique across the registry, and reference-sets must be
 * unique. Throws on the first issue: a bad registry fails fast at startup
 * rather than mis-binding device identity at runtime.
 */
export function assertDeviceRegistryValid(
  records: readonly DeviceTrustRecord[] = DEVICE_REGISTRY,
): void {
  const issues: DeviceRegistryValidationIssue[] = [];
  const addresses = new Set<string>();
  const refKeys = new Set<string>();
  records.forEach((record, index) => {
    const address = deriveDeviceSigningAddress(record.deviceRef);
    if (!address) {
      issues.push({
        index,
        message:
          "deviceRef must carry exactly one eip155:<chainId>/address externalReference",
      });
      return;
    }
    if (addresses.has(address)) {
      issues.push({ index, message: `duplicate signing address ${address}` });
    }
    addresses.add(address);
    const key = deviceRefKey(record.deviceRef);
    if (refKeys.has(key)) {
      issues.push({ index, message: "duplicate deviceRef reference set" });
    }
    refKeys.add(key);
  });
  if (issues.length > 0) {
    throw new Error(
      `device-trust registry invalid: ${issues
        .map((i) => `#${i.index} ${i.message}`)
        .join("; ")}`,
    );
  }
}

assertDeviceRegistryValid();
