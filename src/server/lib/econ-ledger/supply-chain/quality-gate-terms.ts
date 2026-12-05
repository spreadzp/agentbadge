import { z } from "zod";
import {
  MEASUREMENT_PROPERTIES,
  TRUST_LEVELS,
} from "../../process/measurement/types";

const DECIMAL_STRING_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const decimalString = z.string().regex(DECIMAL_STRING_RE).max(32);

function compareDecimalStrings(a: string, b: string): number {
  const negA = a.startsWith("-");
  const negB = b.startsWith("-");
  if (negA !== negB) return negA ? -1 : 1;
  const parse = (value: string) => {
    const unsigned = value.replace(/^-/, "");
    const [intPart, fracPart = ""] = unsigned.split(".");
    return { intPart: intPart.replace(/^0+(?=\d)/, ""), fracPart: fracPart.replace(/0+$/, "") };
  };
  const x = parse(a);
  const y = parse(b);
  let cmp = x.intPart.length - y.intPart.length;
  if (cmp === 0) cmp = x.intPart.localeCompare(y.intPart);
  if (cmp === 0) {
    const width = Math.max(x.fracPart.length, y.fracPart.length);
    cmp = x.fracPart.padEnd(width, "0").localeCompare(y.fracPart.padEnd(width, "0"));
  }
  if (cmp === 0) return 0;
  const ordered = cmp < 0 ? -1 : 1;
  return negA ? -ordered : ordered;
}

export const QualityGateMeasurementRequirementSchema = z.object({
  property: z.enum(MEASUREMENT_PROPERTIES),
  unit: z.string().min(1).max(32),
  min: decimalString.optional(),
  max: decimalString.optional(),
  minTrustLevel: z.enum(TRUST_LEVELS),
  onViolation: z.enum(["reject", "dispute"]).optional(),
}).strict().superRefine((req, ctx) => {
  if (req.min !== undefined && req.max !== undefined && compareDecimalStrings(req.min, req.max) > 0) {
    ctx.addIssue({ code: "custom", path: ["min"], message: "min must be <= max" });
  }
});

export const QualityGateHoldPolicySchema = z.object({
  recheckMs: z.number().int().min(1_000).max(3_600_000),
  maxHoldMs: z.number().int().min(60_000).max(604_800_000),
}).strict().superRefine((policy, ctx) => {
  if (policy.recheckMs > policy.maxHoldMs) {
    ctx.addIssue({ code: "custom", path: ["recheckMs"], message: "recheckMs must be <= maxHoldMs" });
  }
});

export const QualityGateDisputePolicySchema = z.object({
  ttlSec: z.number().int().min(60).max(2_592_000),
}).strict();

export const QualityGateTermsSchema = z.object({
  enabled: z.boolean(),
  rulesVersion: z.string().min(1).max(128),
  requiredEvidence: z.array(z.enum(MEASUREMENT_PROPERTIES)).min(1).max(16),
  measurementRequirements: z.array(QualityGateMeasurementRequirementSchema).max(16),
  holdPolicy: QualityGateHoldPolicySchema,
  disputePolicy: QualityGateDisputePolicySchema,
}).strict().superRefine((policy, ctx) => {
  if (new Set(policy.requiredEvidence).size !== policy.requiredEvidence.length) {
    ctx.addIssue({ code: "custom", path: ["requiredEvidence"], message: "requiredEvidence entries must be unique" });
  }
});

export type QualityGateTerms = z.infer<typeof QualityGateTermsSchema>;

export function parseQualityGateTerms(input: unknown): QualityGateTerms {
  const parsed = QualityGateTermsSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "qualityGate"}: ${issue.message}`)
      .join("; ");
    throw new Error(`terms.qualityGate invalid: ${detail}`);
  }
  return parsed.data;
}

export interface OfferQualityGateRead {
  qualityGate?: QualityGateTerms;
  qualityGateError?: string;
}

export function readOfferQualityGate(
  terms: { qualityGate?: unknown } | undefined,
): OfferQualityGateRead {
  if (terms?.qualityGate === undefined) return {};
  const parsed = QualityGateTermsSchema.safeParse(terms.qualityGate);
  if (parsed.success) return { qualityGate: parsed.data };
  return { qualityGateError: "invalid terms.qualityGate" };
}
