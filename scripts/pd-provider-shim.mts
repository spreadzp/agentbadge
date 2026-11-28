#!/usr/bin/env bun
/**
 * pd-provider-shim — EPIC-260 live-run bridge.
 *
 * Exposes the PD provider contract (POST/GET/DELETE /sessions,
 * {sessionRef,status,prNumber?,headSha?}) in front of a real agent
 * runtime that doesn't speak it natively. Point
 * `PD_<NAME>_ENDPOINT`/`PD_<NAME>_TOKEN` at this shim.
 *
 * Modes:
 *   --mode devin   translate sessions to the real Devin v1 API
 *                  (api.devin.ai; env DEVIN_API_KEY, optional
 *                  DEVIN_BASE_URL override, DEVIN_ORG_ID+DEVIN_V3_TOKEN
 *                  for archive-on-cancel)
 *   --mode manual  operator runs the task in a terminal; session state
 *                  lives in a JSON file, advanced via --status commands
 *
 * Serve:
 *   bun scripts/pd-provider-shim.mts --serve --name devin --mode devin \
 *     --port 5611 --token <shared-secret>
 *
 * Operator commands (manual mode, same --name/--store):
 *   bun scripts/pd-provider-shim.mts --name hermes --list
 *   bun scripts/pd-provider-shim.mts --name hermes --status <ref> running
 *   bun scripts/pd-provider-shim.mts --name hermes --status <ref> completed \
 *     --pr 42 --sha abc123
 *
 * Session store: .data/pd-provider-shim-<name>.json (survives restarts).
 * --token unset → no auth check (local dev; warning printed).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Phase = "starting" | "running" | "completed" | "failed" | "cancelled";
const PHASES: Phase[] = ["starting", "running", "completed", "failed", "cancelled"];

interface SessionRec {
  ref: string;
  providerId?: string;
  providerUrl?: string;
  status: Phase;
  prNumber?: number;
  headSha?: string;
  createdAtMs: number;
  spec: Record<string, unknown>;
}
type Store = Record<string, SessionRec>;

// ─── args / env ───────────────────────────────────────────────────

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (k: string) => argv.includes(`--${k}`);

const NAME = arg("name") ?? "devin";
const MODE = arg("mode") ?? "devin";
const PORT = Number(arg("port") ?? 5611);
const TOKEN = arg("token") ?? process.env[`PD_${NAME.toUpperCase()}_TOKEN`];
const STORE_PATH =
  arg("store") ?? join(process.cwd(), ".data", `pd-provider-shim-${NAME}.json`);

const DEVIN_BASE = (process.env.DEVIN_BASE_URL ?? "https://api.devin.ai").replace(/\/+$/, "");
const DEVIN_KEY = process.env.DEVIN_API_KEY ?? "";
const DEVIN_ORG_ID = process.env.DEVIN_ORG_ID;
const DEVIN_V3_TOKEN = process.env.DEVIN_V3_TOKEN;

// ─── store ────────────────────────────────────────────────────────

function loadStore(): Store {
  try {
    return JSON.parse(readFileSync(STORE_PATH, "utf-8")) as Store;
  } catch {
    return {};
  }
}
function saveStore(s: Store): void {
  mkdirSync(dirname(STORE_PATH), { recursive: true });
  writeFileSync(STORE_PATH, JSON.stringify(s, null, 2));
}

// ─── devin runtime ────────────────────────────────────────────────

const STATUS_MAP: Record<string, Phase> = {
  new: "starting",
  claimed: "starting",
  resume_requested: "starting",
  resumed: "starting",
  working: "running",
  finishing: "running",
  blocked: "running",
  finished: "completed",
  expired: "cancelled",
  suspend_requested: "cancelled",
  suspend_requested_frontend: "cancelled",
};

async function devinFetch(path: string, init?: RequestInit): Promise<unknown> {
  if (!DEVIN_KEY) throw new Error("DEVIN_API_KEY is not set");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`${DEVIN_BASE}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: {
        authorization: `Bearer ${DEVIN_KEY}`,
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`devin HTTP ${res.status} ${path}`);
    return res.json();
  } finally {
    clearTimeout(t);
  }
}

function renderPrompt(spec: Record<string, unknown>): string {
  const rework = spec.reworkContext as { iteration?: number; priorPrNumber?: number; priorHeadSha?: string } | undefined;
  const instructions =
    spec.instructions === undefined
      ? "(no instructions supplied)"
      : typeof spec.instructions === "string"
        ? spec.instructions
        : "```json\n" + JSON.stringify(spec.instructions, null, 2) + "\n```";
  const budget = spec.budget as { amount?: string; currency?: string } | undefined;
  return [
    `# Process Demo — ${spec.role} for task ${spec.taskId}`,
    "",
    `Repository: ${spec.repositoryFullName}`,
    `Branch: \`${spec.branch}\` — create it off the default branch; ALL commits go to this branch.`,
    `Allowed actions: ${(spec.allowedActions as string[])?.join(", ") ?? "n/a"}`,
    `Execution: ${spec.executionId}${rework?.iteration ? ` · iteration ${rework.iteration}` : ""}`,
    budget?.amount ? `Budget: ${budget.amount} ${budget.currency ?? "USDC"}` : "",
    "",
    "## Instructions",
    instructions,
    "",
    "## Rules",
    `- Commit and push ONLY to \`${spec.branch}\` — the platform binds evidence by branch name.`,
    "- When finished, open a pull request and report `pr_number` + `head_sha` via structured output.",
    rework?.priorPrNumber
      ? `- This is rework of PR #${rework.priorPrNumber}${rework.priorHeadSha ? ` (prior head ${rework.priorHeadSha})` : ""} — address the review comments.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const STRUCTURED_SCHEMA = {
  type: "object",
  properties: {
    pr_number: { type: "number" },
    head_sha: { type: "string" },
    summary: { type: "string" },
  },
};

async function devinStart(spec: Record<string, unknown>): Promise<Partial<SessionRec>> {
  const r = (await devinFetch("/v1/sessions", {
    method: "POST",
    body: JSON.stringify({
      prompt: renderPrompt(spec),
      idempotent: false,
      title: `pd/${spec.executionId} ${spec.role}`,
      tags: ["process-demo", String(spec.taskId)],
      structured_output_schema: STRUCTURED_SCHEMA,
      enable_structured_output: true,
    }),
  })) as { session_id?: string; url?: string };
  if (!r.session_id) throw new Error("devin returned no session_id");
  return { providerId: r.session_id, providerUrl: r.url, status: "starting" };
}

async function devinGet(id: string): Promise<Record<string, unknown>> {
  // docs disagree on singular vs plural — try plural, fall back on 404.
  try {
    return (await devinFetch(`/v1/sessions/${id}`)) as Record<string, unknown>;
  } catch {
    return (await devinFetch(`/v1/session/${id}`)) as Record<string, unknown>;
  }
}

async function devinPoll(rec: SessionRec): Promise<Partial<SessionRec>> {
  if (!rec.providerId) return {};
  const d = await devinGet(rec.providerId);
  const status = STATUS_MAP[String(d.status_enum)] ?? "running";
  const so = (d.structured_output ?? {}) as { pr_number?: number; head_sha?: string };
  const prUrl =
    (d.pull_request as { pull_request_url?: string; url?: string })?.pull_request_url ??
    (d.pull_request as { url?: string })?.url;
  const prFromUrl = prUrl ? Number(/\/pull\/(\d+)/.exec(prUrl)?.[1]) : undefined;
  return {
    status,
    prNumber: so.pr_number ?? (Number.isFinite(prFromUrl) ? prFromUrl : undefined),
    headSha: so.head_sha,
  };
}

async function devinCancel(rec: SessionRec): Promise<void> {
  if (!rec.providerId) return;
  if (DEVIN_ORG_ID && DEVIN_V3_TOKEN) {
    await fetch(
      `${DEVIN_BASE}/v3/organizations/${DEVIN_ORG_ID}/sessions/${rec.providerId}/archive`,
      { method: "POST", headers: { authorization: `Bearer ${DEVIN_V3_TOKEN}` } },
    ).catch(() => {});
    return;
  }
  // v1 has no cancel — best-effort: ask the session to stop.
  await devinFetch(`/v1/session/${rec.providerId}/message`, {
    method: "POST",
    body: JSON.stringify({ message: "Session cancelled by the operator. Please stop work and report what you have." }),
  }).catch(() => {});
}

// ─── manual runtime ───────────────────────────────────────────────

function manualStart(spec: Record<string, unknown>, ref: string): void {
  const sheet = join(
    dirname(STORE_PATH),
    `pd-shim-task-${ref}.md`,
  );
  mkdirSync(dirname(STORE_PATH), { recursive: true });
  writeFileSync(sheet, renderPrompt(spec));
  console.log(`\n[manual] NEW SESSION ${ref}`);
  console.log(`[manual] task sheet → ${sheet}`);
  console.log(`[manual] work it, then: --status ${ref} running → ... → completed --pr N --sha X\n`);
}

// ─── contract handlers ────────────────────────────────────────────

async function startSession(spec: Record<string, unknown>): Promise<SessionRec> {
  for (const k of ["executionId", "taskId", "role", "repositoryFullName", "branch"]) {
    if (!spec[k]) throw Object.assign(new Error(`TaskSpec missing ${k}`), { status: 400 });
  }
  const store = loadStore();
  const ref = `${NAME}-${Date.now().toString(36)}-${Object.keys(store).length + 1}`;
  const rec: SessionRec = { ref, status: "starting", createdAtMs: Date.now(), spec };
  if (MODE === "devin") Object.assign(rec, await devinStart(spec));
  else manualStart(spec, ref);
  store[ref] = rec;
  saveStore(store);
  return rec;
}

async function pollSession(ref: string): Promise<SessionRec | undefined> {
  const store = loadStore();
  const rec = store[ref];
  if (!rec) return undefined;
  if (MODE === "devin" && rec.providerId && (rec.status === "starting" || rec.status === "running")) {
    try {
      Object.assign(rec, await devinPoll(rec));
      saveStore(store);
    } catch (e) {
      console.error(`[devin] poll ${ref} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  return rec;
}

async function cancelSession(ref: string): Promise<SessionRec | undefined> {
  const store = loadStore();
  const rec = store[ref];
  if (!rec) return undefined;
  if (MODE === "devin") await devinCancel(rec);
  rec.status = "cancelled";
  saveStore(store);
  return rec;
}

// ─── http ─────────────────────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function serve(): Promise<void> {
  if (!TOKEN) console.warn("[shim] WARNING: no --token — accepting unauthenticated requests");
  Bun.serve({
    port: PORT,
    async fetch(req) {
      if (TOKEN && req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return json({ error: "unauthorized" }, 401);
      }
      const url = new URL(req.url);
      const m = /^\/sessions(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) return json({ error: "not found" }, 404);
      try {
        if (req.method === "POST" && !m[1]) {
          const rec = await startSession(await req.json());
          return json({ sessionRef: rec.ref, status: rec.status });
        }
        if (req.method === "GET" && m[1]) {
          const rec = await pollSession(m[1]);
          if (!rec) return json({ error: "no such session" }, 404);
          return json({
            status: rec.status,
            ...(rec.prNumber ? { prNumber: rec.prNumber } : {}),
            ...(rec.headSha ? { headSha: rec.headSha } : {}),
            ...(rec.providerUrl ? { providerUrl: rec.providerUrl } : {}),
          });
        }
        if (req.method === "DELETE" && m[1]) {
          const rec = await cancelSession(m[1]);
          if (!rec) return json({ error: "no such session" }, 404);
          return json({ status: "cancelled" });
        }
        return json({ error: "method not allowed" }, 405);
      } catch (e) {
        const status = (e as { status?: number }).status ?? 502;
        return json({ error: e instanceof Error ? e.message : String(e) }, status);
      }
    },
  });
  console.log(`[shim] ${NAME} (${MODE}) on :${PORT} · store ${STORE_PATH}`);
}

// ─── cli ──────────────────────────────────────────────────────────

if (flag("serve")) {
  await serve();
} else if (flag("list")) {
  const store = loadStore();
  for (const r of Object.values(store)) {
    console.log(`${r.ref}  ${r.status}  pr=${r.prNumber ?? "-"}  sha=${r.headSha ?? "-"}  ${r.providerUrl ?? ""}`);
  }
  if (!Object.keys(store).length) console.log("(no sessions)");
} else if (argv.includes("--status")) {
  // --status <ref> <phase> [--pr N] [--sha X]
  const i = argv.indexOf("--status");
  const sessionRef = argv[i + 1] ?? "";
  const phaseArg = argv[i + 2] ?? "";
  const store = loadStore();
  const rec = store[sessionRef];
  if (!rec) {
    console.error(`no such session: ${sessionRef}`);
    process.exit(1);
  }
  if (!PHASES.includes(phaseArg as Phase)) {
    console.error(`phase must be one of ${PHASES.join("|")}`);
    process.exit(1);
  }
  rec.status = phaseArg as Phase;
  const pr = arg("pr");
  const sha = arg("sha");
  if (pr) rec.prNumber = Number(pr);
  if (sha) rec.headSha = sha;
  saveStore(store);
  console.log(`${sessionRef} → ${rec.status} pr=${rec.prNumber ?? "-"} sha=${rec.headSha ?? "-"}`);
} else {
  console.log("pd-provider-shim — see header. Quick start:");
  console.log("  --serve --name devin --mode devin --port 5611 --token <t>");
  console.log("  --serve --name hermes --mode manual --port 5610 --token <t>");
  console.log("  --name hermes --list | --status <ref> <phase> [--pr N] [--sha X]");
}
