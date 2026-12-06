/** SLICE-244-3a (A2): bounded device-time sanity validation at ingest. */
import type { DeviceTrustRecord } from "../../../../config/device-trust";

export const DEFAULT_MAX_FORWARD_SKEW_MS = 5 * 60 * 1000;

export type TemporalClaimVerdict =
  | "VALID"
  | "INVALID_FORWARD_SKEW"
  | "INVALID_BACKWARD_SKEW";

export class MeasurementTemporalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeasurementTemporalConfigError";
  }
}

const validSkew = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Resolve the mandatory class bound. This is configuration, not attacker
 *  input: missing/invalid values are thrown, never silently defaulted. */
export function backwardSkewMsForDevice(record: DeviceTrustRecord): number {
  const deviceClass =
    typeof record.deviceClass === "string" && record.deviceClass.trim().length > 0
      ? record.deviceClass
      : "<missing-device-class>";
  if (!validSkew(record.maxBackwardSkewMs)) {
    throw new MeasurementTemporalConfigError(
      `measurement temporal configuration invalid: maxBackwardSkewMs must be a non-negative safe integer for device class ${deviceClass}`,
    );
  }
  if (deviceClass === "<missing-device-class>") {
    throw new MeasurementTemporalConfigError(
      "measurement temporal configuration invalid: deviceClass must be non-empty",
    );
  }
  return record.maxBackwardSkewMs;
}

export function forwardSkewMs(value: number | undefined): number {
  const resolved = value ?? DEFAULT_MAX_FORWARD_SKEW_MS;
  if (!validSkew(resolved)) {
    throw new MeasurementTemporalConfigError(
      "measurement temporal configuration invalid: maxForwardSkewMs must be a non-negative safe integer",
    );
  }
  return resolved;
}

/** Inclusive bounds: [receivedAt-maxBackward, receivedAt+maxForward]. */
export function evaluateTemporalClaim(args: {
  observedAt: string;
  receivedAt: Date;
  maxBackwardSkewMs: number;
  maxForwardSkewMs: number;
}): { ok: true; verdict: "VALID" } | { ok: false; verdict: Exclude<TemporalClaimVerdict, "VALID">; message: string } {
  const observedMs = Date.parse(args.observedAt);
  const receivedMs = args.receivedAt.getTime();
  if (!Number.isFinite(receivedMs)) {
    throw new MeasurementTemporalConfigError(
      "measurement temporal configuration invalid: injected receive clock returned an invalid Date",
    );
  }
  const forwardLimit = receivedMs + args.maxForwardSkewMs;
  if (observedMs > forwardLimit) {
    return {
      ok: false,
      verdict: "INVALID_FORWARD_SKEW",
      message: `observedAt exceeds receive time plus maxForwardSkewMs (${args.maxForwardSkewMs}ms)`,
    };
  }
  const backwardLimit = receivedMs - args.maxBackwardSkewMs;
  if (observedMs < backwardLimit) {
    return {
      ok: false,
      verdict: "INVALID_BACKWARD_SKEW",
      message: `observedAt predates receive time minus maxBackwardSkewMs (${args.maxBackwardSkewMs}ms)`,
    };
  }
  return { ok: true, verdict: "VALID" };
}

/** Combined ingest-stage check (A2): resolves the mandatory class backward
 *  bound and the forward bound, then evaluates the inclusive window.
 *  Returns null when the claim is temporally valid. */
export function temporalViolation(args: {
  observedAt: string;
  receivedAt: Date;
  record: DeviceTrustRecord;
  maxForwardSkewMs?: number;
}): { verdict: "INVALID_FORWARD_SKEW" | "INVALID_BACKWARD_SKEW"; message: string } | null {
  const result = evaluateTemporalClaim({
    observedAt: args.observedAt,
    receivedAt: args.receivedAt,
    maxBackwardSkewMs: backwardSkewMsForDevice(args.record),
    maxForwardSkewMs: forwardSkewMs(args.maxForwardSkewMs),
  });
  return result.ok ? null : { verdict: result.verdict, message: result.message };
}
