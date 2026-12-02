/**
 * x402 manifest/submitted-path probe-candidate selection.
 *
 * Manifest services are hostile input: only same-origin `/`-paths and
 * GET/POST are ever probed. Extracted from x402-fetcher to keep the
 * fetcher below the project max-lines gate.
 */

const MAX_PROBE_CANDIDATES = 3;

export interface ProbeCandidate {
  path: string;
  method: "GET" | "POST";
}

/**
 * Paid endpoints declared by the manifest. Only same-origin absolute
 * paths (`/x`) — a manifest is untrusted content and must never steer
 * the scanner to another origin. GET/POST only; default GET.
 */
export function pickProbeCandidates(manifest: unknown): ProbeCandidate[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const services = (manifest as Record<string, unknown>).services;
  if (!Array.isArray(services)) return [];

  const seen = new Set<string>();
  const out: ProbeCandidate[] = [];
  for (const s of services) {
    if (out.length >= MAX_PROBE_CANDIDATES) break;
    if (typeof s !== "object" || s === null) continue;
    const path = (s as Record<string, unknown>).path;
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) continue;
    const rawMethod = (s as Record<string, unknown>).method;
    const method = typeof rawMethod === "string" ? rawMethod.toUpperCase() : "GET";
    if (method !== "GET" && method !== "POST") continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, method });
  }
  return out;
}

/** Merge the submitted-path fallback ahead of manifest candidates, deduped by `METHOD path`. */
export function mergeProbeCandidates(
  manifest: unknown,
  submittedPath?: string,
): ProbeCandidate[] {
  const out: ProbeCandidate[] = [];
  const seen = new Set<string>();
  const add = (path: string, method: "GET" | "POST") => {
    if (out.length >= MAX_PROBE_CANDIDATES) return;
    if (!path.startsWith("/") || path.startsWith("//")) return;
    const key = `${method} ${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, method });
  };

  if (submittedPath && submittedPath !== "/") add(submittedPath, "GET");
  for (const candidate of pickProbeCandidates(manifest)) {
    add(candidate.path, candidate.method);
  }
  return out;
}
