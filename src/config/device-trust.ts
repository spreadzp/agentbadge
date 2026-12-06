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

export interface DeviceTrustSecureElement {
  /** Pointer/reference to secure-element attestation evidence. Presence of
   *  this object alone is insufficient: validTo must cover the conservative
   *  assessment boundary before SECURE_DEVICE is assigned. */
  readonly attestationRef: string;
  /** ISO date/datetime after which the attestation no longer counts. */
  readonly validTo: string;
  readonly body?: unknown;
}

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
  /** Device class for the mandatory temporal backward-skew bound (A2). */
  readonly deviceClass: string;
  /** Max receivedAt-observedAt per class, ms. Mandatory — no hidden default. */
  readonly maxBackwardSkewMs: number;
  /** ActorRef shape: type DEVICE + externalReferences (see key binding above). */
  readonly deviceRef: {
    readonly type: "DEVICE";
    readonly externalReferences: readonly {
      readonly namespace: string;
      readonly referenceType: string;
      readonly value: string;
    }[];
  };
  /** Secure-element attestation metadata. A bare boolean is deliberately
   *  not accepted: undated config presence must not elevate trust. */
  readonly secureElement?: DeviceTrustSecureElement;
  readonly calibrations?: readonly DeviceTrustCalibration[];
  readonly verifications?: readonly DeviceTrustVerification[];
  /** Wedge exit (D-240-Q4): re-registration lineage note when a device
   *  key/identity is replaced after a sequence wedge. */
  readonly replaces?: string;
  readonly note?: string;
}

import { DEVICE_REGISTRY } from "./device-registry";
export { DEVICE_REGISTRY } from "./device-registry";

const EIP155_NAMESPACE_RE = /^eip155:\d+$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const validUtcDateParts = (year: number, month: number, day: number): boolean => {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
};

const validTimeParts = (hour: number, minute: number, second: number): boolean =>
  hour <= 23 && minute <= 59 && second <= 59;

const validOffset = (zone: string): boolean => {
  if (zone === "Z") return true;
  const hour = Number(zone.slice(1, 3));
  const minute = Number(zone.slice(4, 6));
  return validTimeParts(hour, minute, 0);
};

/** Parse registry validity dates deterministically. A date-only validTo means
 *  valid through the end of that UTC day. Calendar/time/offset components are
 *  range-checked before Date.parse because JavaScript normalizes some invalid
 *  ISO dates (for example Feb 31) instead of returning NaN. */
export function trustValidToMillis(value: string): number | null {
  const dateOnly = DATE_ONLY_RE.exec(value);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly;
    if (!validUtcDateParts(Number(y), Number(mo), Number(d))) return null;
    return Date.parse(`${value}T23:59:59.999Z`);
  }
  const dateTime = ISO_DATETIME_RE.exec(value);
  if (!dateTime) return null;
  const [, y, mo, d, h, mi, sec, zone] = dateTime;
  if (
    !validUtcDateParts(Number(y), Number(mo), Number(d)) ||
    !validTimeParts(Number(h), Number(mi), Number(sec)) ||
    !validOffset(zone!)
  ) {
    return null;
  }
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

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
const SENSITIVE_KEY_RE = /(private[_-]?key|secret|password|token|mnemonic|seed)/i;

function scanNoSecrets(
  value: unknown,
  path: string,
  issues: DeviceRegistryValidationIssue[],
  index: number,
  depth = 0,
): void {
  if (value === null || value === undefined) return;
  if (depth > 8) {
    issues.push({ index, message: `${path} exceeds validation depth; possible cyclic/non-plain config` });
    return;
  }
  if (typeof value === "string") {
    if (/process\.env\b/i.test(value) || /\benv\s*[:=]/i.test(value)) {
      issues.push({ index, message: `${path} must not reference environment variables` });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => scanNoSecrets(item, `${path}[${i}]`, issues, index, depth + 1));
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      issues.push({ index, message: `${path}.${key} looks like a secret-bearing field` });
    }
    scanNoSecrets(nested, `${path}.${key}`, issues, index, depth + 1);
  }
}

function validateTrustMetadata(
  record: DeviceTrustRecord,
  index: number,
  issues: DeviceRegistryValidationIssue[],
): void {
  const badDate = (path: string, value: string) => {
    if (trustValidToMillis(value) === null) {
      issues.push({ index, message: `${path} must be ISO date/datetime validTo` });
    }
  };
  const nonEmpty = (path: string, value: string | undefined) => {
    if (!value || value.trim().length === 0 || value.length > 512) {
      issues.push({ index, message: `${path} must be a non-empty bounded reference` });
    }
  };
  if (record.secureElement) {
    nonEmpty("secureElement.attestationRef", record.secureElement.attestationRef);
    badDate("secureElement.validTo", record.secureElement.validTo);
  }
  record.calibrations?.forEach((calibration, i) => {
    nonEmpty(`calibrations[${i}].certificateRef`, calibration.certificateRef);
    badDate(`calibrations[${i}].validTo`, calibration.validTo);
  });
  record.verifications?.forEach((verification, i) => {
    nonEmpty(`verifications[${i}].verifierRef`, verification.verifierRef);
    nonEmpty(`verifications[${i}].evidenceRef`, verification.evidenceRef);
    if (verification.validTo !== undefined) {
      badDate(`verifications[${i}].validTo`, verification.validTo);
    }
  });
  scanNoSecrets(record, "record", issues, index);
}

export function assertDeviceRegistryValid(
  records: readonly DeviceTrustRecord[] = DEVICE_REGISTRY,
): void {
  const issues: DeviceRegistryValidationIssue[] = [];
  const addresses = new Set<string>();
  const refKeys = new Set<string>();
  const classBounds = new Map<string, number>();
  records.forEach((record, index) => {
    validateTrustMetadata(record, index, issues);
    const cls = record.deviceClass;
    if (typeof cls !== "string" || cls.trim().length === 0 || cls.length > 128) {
      issues.push({ index, message: "deviceClass must be a non-empty bounded string" });
    } else {
      const prior = classBounds.get(cls);
      const bad = !Number.isSafeInteger(record.maxBackwardSkewMs) || record.maxBackwardSkewMs < 0;
      if (bad) {
        issues.push({ index, message: `maxBackwardSkewMs must be a non-negative safe integer for device class ${cls}` });
      } else if (prior !== undefined && prior !== record.maxBackwardSkewMs) {
        issues.push({ index, message: `conflicting maxBackwardSkewMs values for device class ${cls}` });
      }
      classBounds.set(cls, record.maxBackwardSkewMs);
    }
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
