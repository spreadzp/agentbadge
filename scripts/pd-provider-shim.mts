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
 *   --mode devin     translate sessions to the real Devin v1 REST API
 *                    (api.devin.ai; env DEVIN_API_KEY org key, optional
 *                    DEVIN_BASE_URL, DEVIN_ORG_ID+DEVIN_V3_TOKEN for
 *                    archive-on-cancel)
 *   --mode devin-cli translate sessions to the local `devin` CLI
 *                    (spread2009 login; spawns `devin --cloud -p`, finds sid
 *                    via stdout regex or `acp session/list` by prompt marker,
 *                    polls statusEnum, cancel = stop-message). No API key
 *                    needed — the CLI credential is not a REST Bearer.
 *   --mode manual    operator runs the task in a terminal; session state
 *                    lives in a JSON file, advanced via --status commands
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
const TOKENS = (arg("token") ?? process.env[`PD_${NAME.toUpperCase()}_TOKEN`] ?? "")
  .split(",")
  .map((t) => t.trim())
  .filter(Boolean);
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

// ─── devin-cli runtime (local `devin` CLI, .windsurf/workflows/devin-*) ──

/** Agent-spawned shells poison devin's credential resolution — the
 *  `env -i` clean-env wrapper is REQUIRED (devin-ops workflow, verified
 *  2026-11-19). */
const CLI_ENV = [
  `HOME=${process.env.HOME ?? "/home/dev"}`,
  `PATH=${process.env.HOME ?? "/home/dev"}/.bun/bin:${process.env.HOME ?? "/home/dev"}/.local/bin:/usr/bin:/bin`,
  "TERM=xterm",
];

function cliSh(args: string[], timeoutSec: number): string {
  const r = Bun.spawnSync(
    ["env", "-i", ...CLI_ENV, "timeout", String(timeoutSec), ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  return r.stdout.toString() + r.stderr.toString();
}

/** `devin acp --cloud` session/list → parsed session objects.
 *  Same initialize+list handshake as devin-bridge/watcher.ts. */
function acpSessionList(): Array<Record<string, unknown>> {
  const init = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pd-shim", version: "1" } },
  });
  const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/list", params: {} });
  const out = cliSh([
    "bash", "-c",
    `{ printf '%s\\n' '${init}'; sleep 2; printf '%s\\n' '${list}'; sleep 5; } | devin acp --cloud`,
  ], 40);
  const sessions: Array<Record<string, unknown>> = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith('{"jsonrpc"')) continue;
    try {
      const res = (JSON.parse(line) as { result?: { sessions?: Array<Record<string, unknown>> } }).result;
      if (res?.sessions) sessions.push(...res.sessions);
    } catch { /* acp log lines aren't JSON */ }
  }
  return sessions;
}

function cliStatusToPhase(raw: string): Phase {
  const s = raw.toLowerCase();
  if (/finish|complete|done/.test(s)) return "completed";
  if (/fail|error|expire/.test(s)) return "failed";
  if (/cancel|stop|suspend|archive/.test(s)) return "cancelled";
  if (/new|start|spawn|claim|init|queue/.test(s)) return "starting";
  return "running";
}

/** session/list entry → `_meta["cognition.ai/*"]` bag (verified shape). */
function metaOf(s: Record<string, unknown>): Record<string, unknown> {
  return (s._meta ?? {}) as Record<string, unknown>;
}

async function devinCliStart(spec: Record<string, unknown>): Promise<Partial<SessionRec>> {
  const promptFile = join(
    process.env.TMPDIR ?? "/tmp",
    `pd-shim-prompt-${spec.executionId}-${Date.now()}.md`,
  );
  writeFileSync(promptFile, renderPrompt(spec));
  const spawnedAt = Date.now() - 10_000;
  // `devin --cloud -p` streams and may not exit — timeout kills the local
  // stream only; the cloud session keeps running (watcher.ts:561).
  const out = cliSh(["devin", "--cloud", "-p", "--prompt-file", promptFile], 75);
  let sid = "";
  const m = out.match(/devin-[0-9a-f]{32}|sessions\/([0-9a-f]{32})/);
  if (m) sid = m[0].startsWith("devin-") ? m[0] : `devin-${m[1]}`;
  // Newer CLI doesn't print sid — recover via acp session/list: the session
  // bound to our repo with createdAt > spawn (newest wins).
  for (let i = 0; !sid && i < 4; i++) {
    const sessions = acpSessionList();
    let newest = "";
    let newestAt = spawnedAt;
    for (const s of sessions) {
      const cand = String(s.sessionId ?? "");
      const meta = metaOf(s);
      const created = Date.parse(String(meta["cognition.ai/createdAt"] ?? ""));
      if (!cand || !Number.isFinite(created) || created <= spawnedAt) continue;
      const repos = (meta["cognition.ai/sessionRepos"] ?? []) as Array<{ id?: string }>;
      const repoMatch = repos.some((r) => r.id === spec.repositoryFullName);
      if (repoMatch) {
        sid = cand;
        break;
      }
      if (created > newestAt) {
        newest = cand;
        newestAt = created;
      }
    }
    sid ||= newest;
    if (!sid) await new Promise((r) => setTimeout(r, 5000));
  }
  if (!sid) throw new Error("devin-cli: spawned session not found (stdout + acp session/list)");
  const s = acpSessionList().find((x) => String(x.sessionId) === sid);
  const meta = s ? metaOf(s) : {};
  return {
    providerId: sid,
    providerUrl: (meta["cognition.ai/url"] ?? `https://app.devin.ai/sessions/${sid.replace(/^devin-/, "")}`) as string,
    status: "starting",
  };
}

async function devinCliPoll(rec: SessionRec): Promise<Partial<SessionRec>> {
  if (!rec.providerId) return {};
  const s = acpSessionList().find((x) => String(x.sessionId) === rec.providerId);
  if (!s) return {};
  const meta = metaOf(s);
  const enumRaw = String(meta["cognition.ai/statusEnum"] ?? "");
  const outcome = String(meta["cognition.ai/finishedOutcome"] ?? "");
  let status = cliStatusToPhase(enumRaw);
  // finished-but-suspended = the box went idle, not success — report it as
  // cancelled rather than completed (claim only; collector still verifies).
  if (status === "completed" && /suspend|stop|cancel/.test(outcome)) status = "cancelled";
  const prs = (meta["cognition.ai/sessionPRs"] ?? []) as Array<{ url?: string; state?: string; headRef?: string }>;
  const pr = /\/pull\/(\d+)/.exec(prs[0]?.url ?? "");
  return {
    status,
    prNumber: pr ? Number(pr[1]) : undefined,
    providerUrl: (meta["cognition.ai/url"] ?? rec.providerUrl) as string | undefined,
  };
}

async function devinCliCancel(rec: SessionRec): Promise<void> {
  if (!rec.providerId) return;
  cliSh(
    ["devin", "--cloud", "-p", "Session cancelled by the operator. Please stop work and report what you have.", "-r", rec.providerId],
    20,
  );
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
  else if (MODE === "devin-cli") Object.assign(rec, await devinCliStart(spec));
  else manualStart(spec, ref);
  store[ref] = rec;
  saveStore(store);
  return rec;
}

async function pollSession(ref: string): Promise<SessionRec | undefined> {
  const store = loadStore();
  const rec = store[ref];
  if (!rec) return undefined;
  const livePoll =
    (MODE === "devin" || MODE === "devin-cli") &&
    rec.providerId &&
    (rec.status === "starting" || rec.status === "running");
  if (livePoll) {
    try {
      Object.assign(rec, MODE === "devin" ? await devinPoll(rec) : await devinCliPoll(rec));
      saveStore(store);
    } catch (e) {
      console.error(`[${MODE}] poll ${ref} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  return rec;
}

async function cancelSession(ref: string): Promise<SessionRec | undefined> {
  const store = loadStore();
  const rec = store[ref];
  if (!rec) return undefined;
  if (MODE === "devin") await devinCancel(rec);
  else if (MODE === "devin-cli") await devinCliCancel(rec);
  rec.status = "cancelled";
  saveStore(store);
  return rec;
}

// ─── http ─────────────────────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function serve(): Promise<void> {
  if (!TOKENS.length) console.warn("[shim] WARNING: no --token — accepting unauthenticated requests");
  Bun.serve({
    port: PORT,
    async fetch(req) {
      if (
        TOKENS.length &&
        !TOKENS.some((t) => req.headers.get("authorization") === `Bearer ${t}`)
      ) {
        return json({ error: "unauthorized" }, 401);
      }
      const url = new URL(req.url);
      // Verifier seam (PD_VERIFIER_ENDPOINT): POST /verify with the
      // VerifierCheckInput — honest rule, approve iff both factors pass.
      if (req.method === "POST" && url.pathname === "/verify") {
        try {
          const body = (await req.json()) as {
            reviewerVerdict?: string;
            ciVerdict?: string;
          };
          const ok =
            body.reviewerVerdict === "APPROVED" && body.ciVerdict === "PASSED";
          console.log(
            `[shim] /verify reviewer=${body.reviewerVerdict} ci=${body.ciVerdict} → ${ok ? "APPROVE" : "REJECT"}`,
          );
          return json({ outcome: ok ? "APPROVE" : "REJECT" });
        } catch {
          return json({ error: "bad verify body" }, 400);
        }
      }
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
  console.log("  --serve --name devin --mode devin --port 5611 --token <t>   # REST, needs DEVIN_API_KEY org key");
  console.log("  --serve --name devin --mode devin-cli --port 5611 --token <t> # local devin CLI, no API key");
  console.log("  --serve --name hermes --mode manual --port 5610 --token <t>");
  console.log("  --name hermes --list | --status <ref> <phase> [--pr N] [--sha X]");
}
