/** EPIC-283 SLICE-283-4: pure application handlers for Hedera-paid SKUs. */
import { z } from "zod";
import { scanDomain } from "../../../agent-readiness/scanner/orchestrator";
import { RuleEngine } from "../../../agent-readiness/rule-engine/rule-engine";
import { formatScanReport } from "../../../agent-readiness/report-formatter";
import { assertSafeTarget } from "../../../agent-readiness/scanner/ssrf/ip-guard";
import { BUNDLE_IDS, resolveBundleIds } from "../../../agent-readiness/rule-bundles";
import { getPolicy, type DeliverableInput } from "../eaas/policies";
import { allSkus, defaultSources } from "../service-catalog";
import { sha256Hex } from "./evidence";

export interface HandlerResult {
  status: number;
  body: unknown;
}

export const scanReportInputSchema = z.object({
  url: z.string().min(1).max(2048),
  bundles: z.array(z.string().min(1)).max(5).optional(),
}).strict();

export const eaasEvaluateInputSchema = z.object({
  policy: z.enum(["deliverable-present", "hash-match", "readiness-scan"]),
  deliverable: z.record(z.string(), z.unknown()),
  deliverableUri: z.string().max(2048).optional(),
  expectedHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
}).strict();

export type ScanReportInput = z.infer<typeof scanReportInputSchema>;
export type EaasEvaluateInput = z.infer<typeof eaasEvaluateInputSchema>;

export interface ScanReportDeps {
  scan?: typeof scanDomain;
  timeoutMs?: number;
}

export interface EaasEvaluateDeps {
  registry?: Parameters<typeof getPolicy>[1];
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function normalizePublicHttpUrl(raw: string): URL | null {
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

export async function scanReport(
  input: ScanReportInput,
  deps: ScanReportDeps = {},
): Promise<HandlerResult> {
  const url = normalizePublicHttpUrl(input.url);
  if (!url) {
    return { status: 400, body: { error: "invalid_url", message: "url must be a valid public http(s) URL" } };
  }

  try {
    assertSafeTarget(url.hostname);
  } catch {
    return {
      status: 403,
      body: {
        error: "private_target_forbidden",
        message: "Private, loopback and IP-literal scan targets are refused before fetching",
      },
    };
  }

  let bundles = input.bundles;
  if (bundles?.length) {
    const resolved = resolveBundleIds(bundles);
    if (resolved.unknown.length > 0) {
      return {
        status: 400,
        body: {
          error: "unknown_bundles",
          unknown: resolved.unknown,
          valid: [...BUNDLE_IDS],
        },
      };
    }
    bundles = resolved.ok;
  }

  try {
    const scanner = deps.scan ?? scanDomain;
    const sourceState = await withTimeout(
      scanner(url.toString(), { bundles }),
      deps.timeoutMs ?? 45_000,
      "scan-report",
    );
    const result = RuleEngine.run(sourceState, { packs: bundles });
    const report = formatScanReport(url.toString(), result, { packs: bundles });
    return {
      status: 200,
      body: {
        sku: "hedera:scan-report",
        report,
        rulesEvaluated: result.assertions.length,
        verdict: { score: report.score, grade: report.grade ?? null },
        evidence: {
          reportHash: sha256Hex(report),
          assertions: result.assertions.length,
          totalRules: result.totalRules,
        },
      },
    };
  } catch (error) {
    return {
      status: 502,
      body: {
        error: "scan_failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function eaasEvaluate(
  input: EaasEvaluateInput,
  deps: EaasEvaluateDeps = {},
): Promise<HandlerResult> {
  const deliverableUri = input.deliverableUri
    ?? (typeof input.deliverable.uri === "string" ? input.deliverable.uri : undefined);

  if (input.policy === "readiness-scan") {
    if (!deliverableUri) {
      return { status: 400, body: { error: "deliverable_uri_required", message: "readiness-scan requires deliverableUri or deliverable.uri" } };
    }
    const url = normalizePublicHttpUrl(deliverableUri);
    if (!url) return { status: 400, body: { error: "invalid_url", message: "deliverableUri must be a valid public http(s) URL" } };
    try {
      assertSafeTarget(url.hostname);
    } catch {
      return {
        status: 403,
        body: {
          error: "private_target_forbidden",
          message: "Private, loopback and IP-literal scan targets are refused before evaluation",
        },
      };
    }
  }

  const payload: DeliverableInput = {
    deliverable: input.deliverable,
    deliverableUri,
    expectedHash: input.expectedHash as `0x${string}` | undefined,
  };
  try {
    const policy = getPolicy(input.policy, deps.registry);
    const result = await policy(payload);
    return {
      status: 200,
      body: {
        sku: "hedera:eaas-evaluate",
        policy: input.policy,
        verdict: result.pass ? "pass" : "fail",
        pass: result.pass,
        reason: result.reason,
        evidenceRefs: result.evidence ? [sha256Hex(result.evidence)] : [],
        evidence: result.evidence ?? null,
        evidenceHash: sha256Hex({ input: payload, result }),
      },
    };
  } catch (error) {
    return {
      status: 400,
      body: {
        error: "evaluation_failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function marketFeed(): HandlerResult {
  const generatedAt = new Date().toISOString();
  const services = allSkus(defaultSources())
    .map((sku) => ({
      sku_id: sku.sku_id,
      surface: sku.surface,
      endpoint: sku.endpoint,
      price_usd: sku.price_usd,
      price_native: sku.price_native ?? null,
      enabled: sku.enabled !== false,
      capabilities: sku.capabilities ?? [sku.pricing, sku.auth],
      readiness: sku.readiness_status ?? (sku.enabled === false ? "disabled" : "advertised"),
    }))
    .sort((a, b) => a.sku_id.localeCompare(b.sku_id));
  const snapshot = { services };
  return {
    status: 200,
    body: {
      sku: "hedera:market-feed",
      generatedAt,
      takenAt: generatedAt,
      total: services.length,
      services,
      entries: services,
      snapshotHash: sha256Hex(snapshot),
    },
  };
}
