/** SLICE-240-1: ingest result construction + append-only rejection audit. */
import { createHash, randomUUID } from "node:crypto";
import type {
  MeasurementIngestRecord,
  MeasurementIngestStore,
} from "@agentbadge/database";

import type {
  MeasurementAcceptance,
  MeasurementObservationInput,
  MeasurementRejection,
} from "./types";

const AUDIT_TEXT_CAP = 1000;

/** PostgreSQL text/jsonb cannot store NUL; other control characters make
 *  forensic output ambiguous and attacker-controlled zod messages unbounded
 *  in practice. Escape controls and cap echoed validation text. */
export const sanitizeAuditText = (value: string, cap = AUDIT_TEXT_CAP): string => {
  const escape = (code: number) => `\\u${code.toString(16).padStart(4, "0")}`;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += escape(code);
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i += 1;
      } else {
        out += escape(code);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += escape(code);
    } else {
      out += value[i];
    }
  }
  return Array.from(out).slice(0, cap).join("");
}

export const rejectionOutcome = (
  code: MeasurementRejection["code"],
  message: string,
  extra: Partial<MeasurementRejection> = {},
): { ok: false; rejection: MeasurementRejection } => ({
  ok: false,
  rejection: {
    code,
    message: sanitizeAuditText(message),
    ...extra,
    field: extra.field ? sanitizeAuditText(extra.field, 255) : undefined,
  },
});

export const acceptanceFromRow = (
  row: MeasurementIngestRecord,
  duplicate: boolean,
): MeasurementAcceptance => ({
  ok: true,
  duplicate,
  ingestId: row.ingestId,
  artifactDigest: row.artifactDigest!,
  sequenceNumber: Number(row.sequenceNumber),
  declaredTrustLevel:
    row.declaredTrustLevel as MeasurementAcceptance["declaredTrustLevel"],
  assessedTrustLevel:
    row.assessedTrustLevel as MeasurementAcceptance["assessedTrustLevel"],
  observedAt: row.observedAt!,
  receivedAt: row.receivedAt,
});

export interface RejectionAuditDeps {
  measurementIngests: MeasurementIngestStore;
  tenant?: string;
}

export interface RejectionAuditContext {
  httpWallet: string;
  rawBodySha256?: string;
  rawBodyBytes?: number;
}

const fallbackInputFingerprint = (input: unknown): {
  inputSha256: string | null;
  inputBytes: number | null;
  inputUnrepresentable: boolean;
} => {
  try {
    const text = JSON.stringify(input ?? null);
    if (text === undefined) {
      return { inputSha256: null, inputBytes: null, inputUnrepresentable: true };
    }
    return {
      inputSha256: createHash("sha256").update(text, "utf8").digest("hex"),
      inputBytes: Buffer.byteLength(text, "utf8"),
      inputUnrepresentable: false,
    };
  } catch {
    return { inputSha256: null, inputBytes: null, inputUnrepresentable: true };
  }
};

/** Append-only rejection audit (D-240-Q12): REJECTED rows never block a
 *  later resubmit. The raw attacker payload is deliberately NOT stored: audit
 *  keeps a bounded fingerprint plus attribution/identity metadata. Stream-
 *  scoped identity is set only after registry+signer binding, so throwaway
 *  wallets cannot pad a victim device's stream with forged audit rows. */
const verdictsForRejection = (
  code: MeasurementRejection["code"],
  temporalVerdict: "INVALID_FORWARD_SKEW" | "INVALID_BACKWARD_SKEW" | undefined,
): {
  signatureVerdict: "VALID" | "INVALID" | "NOT_EVALUATED";
  bindingVerdict: "VALID" | "INVALID" | "NOT_EVALUATED";
  temporalVerdict: "VALID" | "INVALID_FORWARD_SKEW" | "INVALID_BACKWARD_SKEW" | "NOT_EVALUATED";
} => {
  if (code === "MEASUREMENT_SCHEMA_INVALID") {
    return { signatureVerdict: "NOT_EVALUATED", bindingVerdict: "NOT_EVALUATED", temporalVerdict: "NOT_EVALUATED" };
  }
  if (code === "MEASUREMENT_SIGNATURE_INVALID") {
    return { signatureVerdict: "INVALID", bindingVerdict: "NOT_EVALUATED", temporalVerdict: "NOT_EVALUATED" };
  }
  if (code === "DEVICE_NOT_REGISTERED" || code === "DEVICE_SIGNER_MISMATCH") {
    return { signatureVerdict: "VALID", bindingVerdict: "INVALID", temporalVerdict: "NOT_EVALUATED" };
  }
  if (code === "MEASUREMENT_INVALID_TEMPORAL_CLAIM") {
    return {
      signatureVerdict: "VALID",
      bindingVerdict: "VALID",
      temporalVerdict: temporalVerdict ?? "INVALID_BACKWARD_SKEW",
    };
  }
  return { signatureVerdict: "VALID", bindingVerdict: "VALID", temporalVerdict: "VALID" };
};

export async function rejectWithAudit(args: {
  deps: RejectionAuditDeps;
  input: unknown;
  outcome: { ok: false; rejection: MeasurementRejection };
  observation?: MeasurementObservationInput;
  artifactDigest?: string | null;
  streamCanonicalDeviceRef?: string | null;
  temporalVerdict?: "INVALID_FORWARD_SKEW" | "INVALID_BACKWARD_SKEW";
  ctx?: RejectionAuditContext;
}): Promise<{ ok: false; rejection: MeasurementRejection }> {
  const { deps, input, outcome, observation, artifactDigest, ctx } = args;
  const { rejection } = outcome;
  const fallback = fallbackInputFingerprint(input);
  const verdicts = verdictsForRejection(rejection.code, args.temporalVerdict);
  await deps.measurementIngests.insertMeasurementIngest({
    ingestId: `mi_${randomUUID()}`,
    artifactDigest: artifactDigest ?? null,
    tenant: deps.tenant,
    canonicalDeviceRef: args.streamCanonicalDeviceRef ?? null,
    property: observation?.property ?? null,
    sequenceNumber:
      observation && Number.isSafeInteger(observation.sequenceNumber)
        ? BigInt(observation.sequenceNumber)
        : null,
    observedAt: observation?.observedAt ?? null,
    declaredTrustLevel: observation?.trustLevel ?? null,
    assessedTrustLevel: null,
    signatureVerdict: verdicts.signatureVerdict,
    bindingVerdict: verdicts.bindingVerdict,
    temporalVerdict: verdicts.temporalVerdict,
    status: "REJECTED",
    rejectCode: rejection.code,
    rejectReason: rejection.message,
    payload: {
      inputOmitted: true,
      inputSha256: ctx?.rawBodySha256 ?? fallback.inputSha256,
      inputBytes: ctx?.rawBodyBytes ?? fallback.inputBytes,
      inputUnrepresentable:
        ctx?.rawBodySha256 === undefined ? fallback.inputUnrepresentable : false,
      httpWallet: ctx?.httpWallet ?? null,
      expectedSequence: rejection.expectedSequence ?? null,
    },
  });
  return outcome;
}
