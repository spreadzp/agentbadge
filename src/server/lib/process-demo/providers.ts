/**
 * EPIC-260 / SLICE-260-3 — external-agent provider adapters.
 *
 * The adapter is the platform boundary to an agent runtime (O3:
 * hermes= coder, devin = reviewer). `start` delivers the TaskSpec
 * and returns a sessionRef; `poll` refreshes the provider's CLAIM
 * of progress — agent-reported status is never evidence, the
 * collector's bound rows are (D-260-20.4/5).
 *
 * `httpProvider` is a thin REST shape: POST {endpoint}/sessions,
 * GET {endpoint}/sessions/{ref}, DELETE {endpoint}/sessions/{ref}.
 * Endpoint+token come from env (`PD_<NAME>_ENDPOINT`,
 * `PD_<NAME>_TOKEN`) — an unconfigured provider answers an honest
 * PROVIDER_UNCONFIGURED at launch, not a fake success.
 */

import type {
  ProviderAdapter,
  SessionPhase,
  SessionPoll,
  SessionStart,
  TaskSpec,
} from "./orchestrate-contracts";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

async function httpJson<T>(
  method: string,
  url: string,
  token: string | undefined,
  body?: unknown,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new ProviderError(
        `provider HTTP ${res.status} for ${method} ${url}`,
        "PROVIDER_HTTP",
      );
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(
      `provider call failed: ${err instanceof Error ? err.message : String(err)}`,
      "PROVIDER_UNREACHABLE",
    );
  } finally {
    clearTimeout(timer);
  }
}

const asPhase = (v: unknown): SessionPhase =>
  v === "starting" ||
  v === "running" ||
  v === "completed" ||
  v === "failed" ||
  v === "cancelled"
    ? v
    : "running";

export function httpProvider(name: string, env: NodeJS.ProcessEnv): ProviderAdapter {
  const prefix = `PD_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const endpoint = env[`${prefix}_ENDPOINT`]?.replace(/\/+$/, "");
  const token = env[`${prefix}_TOKEN`];

  const requireEndpoint = () => {
    if (!endpoint) {
      throw new ProviderError(
        `${prefix}_ENDPOINT is not set — provider "${name}" unconfigured`,
        "PROVIDER_UNCONFIGURED",
      );
    }
    return endpoint;
  };

  return {
    name,
    async start(spec: TaskSpec): Promise<SessionStart> {
      const base = requireEndpoint();
      const r = await httpJson<{ sessionRef?: string; status?: string }>(
        "POST",
        `${base}/sessions`,
        token,
        spec,
      );
      if (!r.sessionRef) {
        throw new ProviderError(
          `provider "${name}" returned no sessionRef`,
          "PROVIDER_BAD_RESPONSE",
        );
      }
      return { sessionRef: r.sessionRef, status: asPhase(r.status) };
    },
    async poll(sessionRef: string): Promise<SessionPoll> {
      const base = requireEndpoint();
      const r = await httpJson<{
        status?: string;
        prNumber?: number;
        headSha?: string;
      }>("GET", `${base}/sessions/${sessionRef}`, token);
      return {
        status: asPhase(r.status),
        ...(typeof r.prNumber === "number" ? { prNumber: r.prNumber } : {}),
        ...(typeof r.headSha === "string" ? { headSha: r.headSha } : {}),
      };
    },
    async cancel(sessionRef: string): Promise<void> {
      const base = requireEndpoint();
      await httpJson("DELETE", `${base}/sessions/${sessionRef}`, token);
    },
  };
}

/** The demo's two runtimes (O3). Registry is a plain map — deps
 *  inject it, tests replace it. */
export function defaultProviders(
  env: NodeJS.ProcessEnv,
): Record<string, ProviderAdapter> {
  return {
    hermes: httpProvider("hermes", env),
    devin: httpProvider("devin", env),
  };
}

// ─── test/offline fake ────────────────────────────────────────────

/** Deterministic in-memory provider — the demo's offline adapter AND
 *  the test double: records every spec it received, answers poll from
 *  a scripted status. Never ships a real sessionRef upstream. */
export class FakeProviderAdapter implements ProviderAdapter {
  readonly name: string;
  readonly started: TaskSpec[] = [];
  readonly cancelled: string[] = [];
  private refCounter = 0;
  private statuses = new Map<string, SessionPoll>();
  /** sessionRef → queued polls; each poll shifts one answer. */
  private script = new Map<string, SessionPoll[]>();
  /** when true, poll throws PROVIDER_UNREACHABLE once per call. */
  pollUnreachable = false;

  constructor(name: string) {
    this.name = name;
  }

  /** Preload scripted poll answers for a session ref — each poll
   *  consumes one answer; when the queue empties the last answer
   *  persists. `setStatus` always wins until the next scripted shift. */
  pushPoll(sessionRef: string, ...answers: SessionPoll[]): void {
    this.script.set(sessionRef, [...answers]);
  }

  async start(spec: TaskSpec): Promise<SessionStart> {
    this.started.push(spec);
    const ref = `${this.name}-session-${++this.refCounter}`;
    this.statuses.set(ref, { status: "running" });
    return { sessionRef: ref, status: "running" };
  }

  setStatus(sessionRef: string, poll: SessionPoll): void {
    this.statuses.set(sessionRef, poll);
  }

  async poll(sessionRef: string): Promise<SessionPoll> {
    if (this.pollUnreachable) {
      throw new ProviderError(`${this.name} unreachable`, "PROVIDER_UNREACHABLE");
    }
    const queued = this.script.get(sessionRef);
    if (queued && queued.length > 0) {
      this.statuses.set(sessionRef, queued.shift()!);
    }
    return this.statuses.get(sessionRef) ?? { status: "running" };
  }

  async cancel(sessionRef: string): Promise<void> {
    this.cancelled.push(sessionRef);
    this.statuses.set(sessionRef, { status: "cancelled" });
  }
}
