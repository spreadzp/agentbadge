import type { SemanticChecker, SemanticCheckResult, Snapshots } from "./helpers";
import { parseJsonBody } from "./helpers";

const MAX_ACCEPTS = 500;

type JsonObject = Record<string, unknown>;

interface FieldObservation {
  present: boolean;
  value: unknown;
}

export interface PaymentFieldInputs {
  liveAccepts: JsonObject[];
  manifest: JsonObject | null;
  services: JsonObject[];
  hasLiveAccepts: boolean;
  hasManifest: boolean;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter((x): x is JsonObject => asObject(x) !== null)
    : [];
}

function hasOwn(obj: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function collectPaymentFieldInputs(sources: Snapshots): PaymentFieldInputs | null {
  const x402Snap = sources["x402"] ?? null;
  if (!x402Snap) return null;
  const doc = asObject(parseJsonBody(x402Snap));
  if (!doc) return null;

  let manifest: JsonObject | null = null;
  let probes: unknown[] = [];
  if ("manifest" in doc || "probes" in doc) {
    manifest = asObject(doc.manifest);
    probes = Array.isArray(doc.probes) ? doc.probes : [];
  } else {
    manifest = doc;
  }

  const liveAccepts: JsonObject[] = [];
  for (const probe of probes) {
    const p = asObject(probe);
    if (!p || !Array.isArray(p.attempts)) continue;
    for (const rawAttempt of p.attempts) {
      const attempt = asObject(rawAttempt);
      if (!attempt || !Array.isArray(attempt.accepts)) continue;
      for (const rawAccept of attempt.accepts.slice(0, MAX_ACCEPTS)) {
        const accept = asObject(rawAccept);
        if (accept) liveAccepts.push(accept);
      }
    }
  }

  const services = objectArray(manifest?.services);
  return {
    liveAccepts,
    manifest,
    services,
    hasLiveAccepts: liveAccepts.length > 0,
    hasManifest: manifest !== null,
  };
}

function present(observations: FieldObservation[]): FieldObservation[] {
  return observations.filter((o) => o.present);
}

function presenceOutcome(
  observations: FieldObservation[],
  valid: (value: unknown) => boolean,
): "found" | "partial" | "absent" {
  const seen = present(observations);
  if (seen.some((o) => valid(o.value))) return "found";
  if (seen.length > 0) return "partial";
  return "absent";
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function nonEmptyAmount(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  const obj = asObject(value);
  return obj !== null && Object.keys(obj).length > 0;
}

function detail(field: string, outcome: string, summary: string, locations: string[] = []): string {
  return JSON.stringify({ field, outcome, summary, locations });
}

function noFieldSource(field: string): SemanticCheckResult {
  return {
    outcome: "no_source",
    detail: detail(field, "no_source", `No x402 manifest or live accepts available for ${field}`),
  };
}

function fieldResult(
  field: string,
  outcome: "found" | "partial" | "absent",
  locations: string[],
): SemanticCheckResult {
  const summaries = {
    found: `${field} is present in x402 payment metadata`,
    partial: `${field} key is present but empty or malformed`,
    absent: `${field} is absent from available x402 payment metadata`,
  } as const;
  return { outcome, detail: detail(field, outcome, summaries[outcome], locations) };
}

function keyObservations(objects: JsonObject[], keys: string[]): FieldObservation[] {
  const out: FieldObservation[] = [];
  for (const obj of objects) {
    for (const key of keys) {
      out.push({ present: hasOwn(obj, key), value: obj[key] });
    }
  }
  return out;
}

function paymentInputsOrNull(sources: Snapshots): PaymentFieldInputs | null {
  const inputs = collectPaymentFieldInputs(sources);
  if (!inputs || (!inputs.hasManifest && !inputs.hasLiveAccepts)) return null;
  return inputs;
}

export const checkerX402FieldPayto: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = paymentInputsOrNull(sources);
  if (!inputs) return noFieldSource("payTo");

  const observations: FieldObservation[] = [
    ...keyObservations(inputs.liveAccepts, ["payTo"]),
  ];
  const locations: string[] = [];
  if (inputs.manifest) {
    observations.push({ present: hasOwn(inputs.manifest, "payTo"), value: inputs.manifest.payTo });
    observations.push(...keyObservations(inputs.services, ["payTo"]));
    locations.push("manifest");
  }
  if (inputs.hasLiveAccepts) locations.unshift("live_accepts");

  return fieldResult("payTo", presenceOutcome(observations, nonEmptyString), locations);
};

export const checkerX402FieldAmount: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = paymentInputsOrNull(sources);
  if (!inputs) return noFieldSource("amount");

  const observations: FieldObservation[] = [
    ...keyObservations(inputs.liveAccepts, ["amount", "maxAmountRequired"]),
    ...keyObservations(inputs.services, ["amount", "price"]),
  ];
  const locations: string[] = [];
  if (inputs.hasLiveAccepts) locations.push("live_accepts");
  if (inputs.hasManifest) locations.push("manifest");

  return fieldResult("amount", presenceOutcome(observations, nonEmptyAmount), locations);
};

export const checkerX402FieldFacilitator: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = paymentInputsOrNull(sources);
  if (!inputs) return noFieldSource("facilitator");

  const observations: FieldObservation[] = [];
  for (const accept of inputs.liveAccepts) {
    observations.push({ present: hasOwn(accept, "facilitator"), value: accept.facilitator });
    const extra = asObject(accept.extra);
    if (extra) {
      observations.push({ present: hasOwn(extra, "facilitator"), value: extra.facilitator });
    }
  }
  if (inputs.manifest) {
    observations.push({ present: hasOwn(inputs.manifest, "facilitator"), value: inputs.manifest.facilitator });
    observations.push(...keyObservations(inputs.services, ["facilitator"]));
  }
  const locations: string[] = [];
  if (inputs.hasLiveAccepts) locations.push("live_accepts");
  if (inputs.hasManifest) locations.push("manifest");

  return fieldResult("facilitator", presenceOutcome(observations, nonEmptyString), locations);
};

function bazaarExtension(owner: JsonObject | null): JsonObject | null {
  const extensions = asObject(owner?.extensions);
  return asObject(extensions?.bazaar);
}

export const checkerX402BazaarDiscoverable: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = collectPaymentFieldInputs(sources);
  if (!inputs?.manifest) {
    return {
      outcome: "no_source",
      detail: detail("bazaar.discoverable", "no_source", "No x402 manifest available for bazaar discovery metadata"),
    };
  }

  const bazaar = bazaarExtension(inputs.manifest);
  const hasFlag = bazaar !== null && hasOwn(bazaar, "discoverable");
  const value = hasFlag ? bazaar!.discoverable : undefined;
  if (value === true) {
    return fieldResult("bazaar.discoverable", "found", ["manifest"]);
  }
  if (hasFlag && typeof value !== "boolean") {
    return fieldResult("bazaar.discoverable", "partial", ["manifest"]);
  }
  return fieldResult("bazaar.discoverable", "absent", ["manifest"]);
};

export const checkerX402BazaarService: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = collectPaymentFieldInputs(sources);
  if (!inputs?.manifest) {
    return {
      outcome: "no_source",
      detail: detail("bazaar.service", "no_source", "No x402 manifest available for bazaar service metadata"),
    };
  }

  let sawBazaarKey = false;
  let sawUsableBazaar = false;
  for (const service of inputs.services) {
    const extensions = asObject(service.extensions);
    if (!extensions || !hasOwn(extensions, "bazaar")) continue;
    sawBazaarKey = true;
    const bazaar = asObject(extensions.bazaar);
    if (bazaar && Object.keys(bazaar).length > 0) sawUsableBazaar = true;
  }

  if (sawUsableBazaar) return fieldResult("bazaar.service", "found", ["manifest"]);
  if (sawBazaarKey) return fieldResult("bazaar.service", "partial", ["manifest"]);
  return fieldResult("bazaar.service", "absent", ["manifest"]);
};
