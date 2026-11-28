/**
 * EPIC-260 / SLICE-260-1 — onboard the two external agent providers
 * (Hermes + Devin cloud) for the process demo:
 *
 *   1. resolve/create each provider's owner EOA (payout recipient —
 *      the wallet bound into every ExecutionBinding);
 *   2. POST /api/v1/agents/register with a sponsored EIP-191 intent —
 *      mints the ERC-8004 AgentRegistration (agent_id, api_key);
 *   3. POST /admin/process-demo/agents — binds the demo profile
 *      (provider/runtime/githubIdentity/payoutWallet) to agent_id
 *      under the operator credential.
 *
 * Secrets (owner keys, agb_ api keys) persist to
 * `.data/process-demo-agents.json` — gitignored, never logged in full.
 *
 * Usage:
 *   PD_OPERATOR_KEY=opk_... [PD_BASE_URL=http://localhost:3000] \
 *     bun scripts/process-demo-onboard-agents.mts
 *
 * Env overrides: PD_HERMES_OWNER_KEY / PD_DEVIN_OWNER_KEY pin the
 * owner EOAs instead of generating throwaway testnet wallets.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { buildRegisterIntent } from "../src/server/lib/agent-registration/intent";
import { resolveVenueNetwork } from "../src/server/lib/venue/chain";

const BASE_URL = process.env.PD_BASE_URL ?? "http://localhost:3000";
const OPERATOR_KEY = process.env.PD_OPERATOR_KEY ?? "";
const STATE_PATH = join(process.cwd(), ".data", "process-demo-agents.json");
const INTENT_TTL_SEC = 600;

interface AgentState {
  ownerKey: `0x${string}`;
  owner: `0x${string}`;
  agentId?: string;
  apiKey?: string;
  profileDone?: boolean;
}
interface State {
  hermes: AgentState;
  devin: AgentState;
}

const PROFILES = [
  {
    slot: "hermes" as const,
    name: "process-demo-hermes-coder",
    provider: "hermes",
    runtime: "hermes-cloud",
    githubIdentity: "hermes-bot",
    capabilities: ["coder", "python", "bugfix"],
    envKey: "PD_HERMES_OWNER_KEY",
  },
  {
    slot: "devin" as const,
    name: "process-demo-devin-reviewer",
    provider: "devin",
    runtime: "devin-cloud",
    githubIdentity: "devin-bot",
    capabilities: ["reviewer", "typescript", "code-review"],
    envKey: "PD_DEVIN_OWNER_KEY",
  },
];

function loadState(): State {
  if (existsSync(STATE_PATH)) {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  }
  return {
    hermes: { ownerKey: "0x", owner: "0x" },
    devin: { ownerKey: "0x", owner: "0x" },
  };
}

function saveState(state: State): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  console.log(`  state → ${STATE_PATH}`);
}

async function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function main(): Promise<void> {
  if (!OPERATOR_KEY) {
    throw new Error("PD_OPERATOR_KEY (opk_ credential) required");
  }
  const net = resolveVenueNetwork();
  const state = loadState();

  for (const p of PROFILES) {
    const s = state[p.slot];
    const envKey = process.env[p.envKey] as `0x${string}` | undefined;
    const key = envKey ?? (s.ownerKey !== "0x" ? s.ownerKey : generatePrivateKey());
    const account = privateKeyToAccount(key);
    s.ownerKey = key;
    s.owner = account.address;
    console.log(`\n== ${p.slot}: owner ${account.address} (${p.provider})`);

    // 2. platform registration (sponsored — treasury mints + transfers)
    if (!s.agentId) {
      const expiresAt = Math.floor(Date.now() / 1000) + INTENT_TTL_SEC;
      const intent = buildRegisterIntent({
        chainId: net.chain.chainId,
        registryAddress: net.identityRegistry,
        owner: account.address,
        name: p.name,
        expiresAt,
      });
      const signature = await account.signMessage({ message: intent });
      const r = await postJson("/api/v1/agents/register", {
        name: p.name,
        capabilities: p.capabilities,
        owner: account.address,
        signature,
        expiresAt,
      });
      if (r.status !== 200 && r.status !== 201) {
        console.error(`  register failed ${r.status}:`, JSON.stringify(r.json));
        continue;
      }
      s.agentId = String(r.json.agent_id);
      s.apiKey = String(r.json.api_key ?? "");
      console.log(`  registered agent_id=${s.agentId}`);
      saveState(state); // api_key is shown once — persist immediately
    } else {
      console.log(`  already registered: ${s.agentId}`);
    }

    // 3. demo profile binding (operator surface)
    if (s.agentId && !s.profileDone) {
      const r = await postJson(
        "/admin/process-demo/agents",
        {
          agentId: s.agentId,
          provider: p.provider,
          runtime: p.runtime,
          githubIdentity: p.githubIdentity,
          payoutWallet: s.owner,
          capabilities: p.capabilities,
        },
        { "x-admin-key": OPERATOR_KEY },
      );
      if (r.status === 200 || r.status === 201) {
        s.profileDone = true;
        console.log(`  demo profile bound (payout ${s.owner})`);
      } else if (
        r.status === 409 &&
        r.json.code === "AGENT_ALREADY_REGISTERED"
      ) {
        s.profileDone = true;
        console.log("  demo profile already bound");
      } else {
        console.error(`  profile failed ${r.status}:`, JSON.stringify(r.json));
      }
      saveState(state);
    }
  }

  const done = PROFILES.every((p) => state[p.slot].profileDone);
  console.log(
    done
      ? "\nOnboarded: hermes(coder) + devin(reviewer) ready for assignment."
      : "\nIncomplete — re-run after fixing the failures above.",
  );
}

await main();
