/**
 * SLICE-282-7 dogfood driver — live receipt-pull matrix against prod.
 *
 * Commands:
 *   pull <keyEnv> <network> <nonce> [tx]     signed pull → verdict JSON
 *   auth <keyEnv> <network> <payer> <nonce>  print X402-Receipt-Auth header only
 *   pay-testnet                              self-settle TwA (testnet) +
 *                                            POST /api/eaas/verdicts → delivered
 *   twa-mainnet <amountAtomic>               direct TwA → payTo on Arc mainnet
 *                                            (process-death: server never sees it)
 *
 * Env:
 *   BASE      default https://agentbadge.xyz
 *   KEYS      path to env file with keys (default hackathon/agents/.env dirs)
 *   PAYER_KEY private key fallback for pull/pay commands
 *   MAINNET_RPC / TESTNET_RPC overrides
 *
 * Never prints key material. Bun: bun scripts/receipt-pull-dogfood.mts <cmd>
 */

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const BASE = process.env.BASE ?? "https://agentbadge.xyz";
const MAINNET_RPC =
  process.env.MAINNET_RPC ?? "https://rpc.blockdaemon.mainnet.arc.io";
const TESTNET_RPC =
  process.env.TESTNET_RPC ??
  "https://rpc.blockdaemon.testnet.arc.io";
const USDC = "0x3600000000000000000000000000000000000000" as const;
const PAY_TO = "0x23dd386015c154758ee765d2A063b94eABb251B3" as const;

const arcChain = (id: number, rpc: string) =>
  ({
    id,
    name: `arc-${id}`,
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  }) as const;

const MAINNET = arcChain(5042, MAINNET_RPC);
const TESTNET = arcChain(5042002, TESTNET_RPC);

function keyFromEnv(spec: string): `0x${string}` {
  // spec = "NAME@/path/.env" | "NAME" (searched in known env files) | raw 0x key
  if (spec.startsWith("0x") && spec.length === 66) return spec as `0x${string}`;
  const [name, file] = spec.includes("@") ? spec.split("@") : [spec, undefined];
  const files = file
    ? [file]
    : [
        "/mnt/new-storage/projects/my/agents-ai/hedera/contracts/.env",
        "/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/hermes-buyer/.env",
        "/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/ide-buyer/.env",
        "/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/aa-buyer/.env",
        "/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/server/.env",
      ];
  for (const f of files) {
    try {
      for (const l of readFileSync(f, "utf8").split("\n")) {
        const m = l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
        if (m && m[1] === name) {
          const v = m[2].trim().replace(/^["']|["']$/g, "");
          if (v.startsWith("0x") && v.length === 66) return v as `0x${string}`;
        }
      }
    } catch {}
  }
  throw new Error(`key ${name} not found`);
}

const TWA_ABI = [
  {
    name: "transferWithAuthorization",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const encB64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Sign the ReceiptPull EIP-712 and return the auth header value. */
async function signPull(
  key: `0x${string}`,
  network: string,
  payer: string,
  nonce: string,
  tx?: string,
) {
  const account = privateKeyToAccount(key);
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = now;
  const expiresAt = now + 240; // ≤300 window
  const chainId = Number(network.split(":")[1]);
  const z32 = `0x${"0".repeat(64)}` as Hex;
  const message = {
    origin: new URL(BASE).origin,
    network,
    payer: payer.toLowerCase() as Hex,
    nonce: nonce as Hex,
    tx: tx && /^0x[0-9a-fA-F]{64}$/.test(tx) ? (tx as Hex) : z32,
    issuedAt: BigInt(issuedAt),
    expiresAt: BigInt(expiresAt),
    challenge: z32,
  };
  const signature = await account.signTypedData({
    domain: { name: "x402 receipt pull", version: "1", chainId },
    types: {
      ReceiptPull: [
        { name: "origin", type: "string" },
        { name: "network", type: "string" },
        { name: "payer", type: "address" },
        { name: "nonce", type: "bytes32" },
        { name: "tx", type: "bytes32" },
        { name: "issuedAt", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
        { name: "challenge", type: "bytes32" },
      ],
    },
    primaryType: "ReceiptPull",
    message,
  });
  return encB64url({
    issuedAt,
    expiresAt,
    challenge: null,
    signature,
  });
}

async function cmdPull() {
  const [keySpec, network, nonce, tx] = process.argv.slice(3);
  const key = keyFromEnv(keySpec!);
  const account = privateKeyToAccount(key);
  const payer = account.address.toLowerCase();
  const auth = await signPull(key, network!, payer, nonce!, tx);
  const url =
    `${BASE}/.well-known/x402-receipt?network=${encodeURIComponent(network!)}` +
    `&payer=${payer}&nonce=${nonce}${tx ? `&tx=${tx}` : ""}`;
  const res = await fetch(url, { headers: { "x402-receipt-auth": auth } });
  console.log(`pull ${network} payer=${account.address} nonce=${nonce!.slice(0, 18)}…`);
  console.log(`HTTP ${res.status}`);
  console.log(JSON.stringify(await res.json(), null, 2));
}

async function cmdAuth() {
  const [keySpec, network, payer, nonce] = process.argv.slice(3);
  const auth = await signPull(
    keyFromEnv(keySpec!),
    network!,
    payer!,
    nonce!,
  );
  console.log(auth);
}

async function twa(
  key: `0x${string}`,
  chain: typeof MAINNET,
  to: `0x${string}`,
  value: bigint,
) {
  const account = privateKeyToAccount(key);
  const pc = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0]) });
  const wc = createWalletClient({ account, chain, transport: http(chain.rpcUrls.default.http[0]) });
  const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to,
    value,
    validAfter: 0n,
    validBefore: BigInt(now + 345600),
    nonce,
  };
  const signature = await account.signTypedData({
    domain: { name: "USDC", version: "2", chainId: chain.id, verifyingContract: USDC },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  const txNonce = await pc.getTransactionCount({
    address: account.address,
    blockTag: "latest",
  });
  const txHash = await wc.writeContract({
    chain,
    nonce: txNonce,
    address: USDC,
    abi: TWA_ABI,
    functionName: "transferWithAuthorization",
    args: [
      authorization.from, authorization.to, authorization.value,
      authorization.validAfter, authorization.validBefore,
      authorization.nonce, signature as Hex,
    ],
  });
  const receipt = await pc.waitForTransactionReceipt({ hash: txHash });
  return { txHash, nonce, receipt, from: account.address };
}

async function cmdTwaMainnet() {
  const amount = BigInt(process.argv[3] ?? "10000");
  const key = keyFromEnv("ARC_OPERATOR_KEY");
  const r = await twa(key, MAINNET, PAY_TO, amount);
  console.log(`mainnet TwA ${r.receipt.status}: tx=${r.txHash}`);
  console.log(`from=${r.from} to=${PAY_TO} value=${amount} nonce=${r.nonce}`);
}

async function cmdPayTestnet() {
  const key = keyFromEnv("AGENT_PRIVATE_KEY@/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/hermes-buyer/.env");
  const account = privateKeyToAccount(key);
  const url = `${BASE}/api/eaas/verdicts`;
  const body = '{"policy":"deliverable-present","deliverable":{"data":{"ok":1}}}';
  const res1 = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-wallet": account.address },
    body,
  });
  if (res1.status !== 402) {
    console.error(`expected 402, got ${res1.status}: ${await res1.text()}`);
    process.exit(1);
  }
  const pr = JSON.parse(
    Buffer.from(res1.headers.get("payment-required")!, "base64").toString(),
  );
  const accept = pr.accepts.find(
    (a: any) =>
      a.scheme === "eip3009-client-broadcast" && a.network === "eip155:5042002",
  );
  if (!accept) {
    console.error("no testnet self-settle rail:", JSON.stringify(pr.accepts));
    process.exit(1);
  }
  const r = await twa(
    key,
    TESTNET,
    accept.payTo,
    BigInt(accept.amount),
  );
  console.log(`testnet TwA ${r.receipt.status}: tx=${r.txHash}`);
  const res2 = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-wallet": account.address,
      "payment-signature": encB64url({ payload: { txHash: r.txHash } }),
    },
    body,
  });
  console.log(`POST verdicts → HTTP ${res2.status}`);
  const txt = await res2.text();
  console.log(txt.slice(0, 600));
  console.log(`\nnonce(payer-side)=${r.nonce}\ntxHash=${r.txHash}\npayer=${account.address}`);
}

async function cmdPayVerdict() {
  // Present an already-broadcast TwA txHash as payment for
  // /api/eaas/verdicts (eip3009-client-broadcast rail + payer binding).
  const txHash = process.argv[3] as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    console.error("usage: pay-verdict <txHash>");
    process.exit(1);
  }
  const key = keyFromEnv("AGENT_PRIVATE_KEY@/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/hermes-buyer/.env");
  const account = privateKeyToAccount(key);
  const url = `${BASE}/api/eaas/verdicts`;
  const body = '{"policy":"deliverable-present","deliverable":{"data":{"dogfood":"DEVIN-TEST-282-7","ok":1}}}';
  const timestamp = Math.floor(Date.now() / 1000);
  // /api/eaas/verdicts has no payerBinding middleware — X-Sig there is
  // read by the quota gate as agentbadge-access:v2 → invalid sig = 401.
  // PAY_NO_SIG=1 sends the bare x402 payment (anonymous pay-per-call).
  const noSig = process.env.PAY_NO_SIG === "1";
  const sigHeaders: Record<string, string> = noSig
    ? {}
    : {
        "x-wallet": account.address,
        "x-sig": await account.signMessage({
          message: [
            "agentbadge-pay:v1",
            `wallet:${account.address.toLowerCase()}`,
            "method:POST",
            "path:/api/eaas/verdicts",
            `payref:${txHash.toLowerCase()}`,
            `timestamp:${timestamp}`,
          ].join("\n"),
        }),
        "x-timestamp": String(timestamp),
      };
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...sigHeaders,
      "payment-signature": encB64url({
        x402Version: 2,
        scheme: "eip3009-client-broadcast",
        network: "eip155:5042002",
        accepted: {
          scheme: "eip3009-client-broadcast",
          network: "eip155:5042002",
          asset: USDC,
        },
        payload: { txHash },
      }),
    },
    body,
  });
  console.log(`POST verdicts (txHash=${txHash.slice(0, 18)}…) → HTTP ${res.status}`);
  const txt = await res.text();
  console.log(txt.slice(0, 1200));
  const payResp = res.headers.get("payment-response");
  if (payResp) {
    console.log(
      "\nPAYMENT-RESPONSE:",
      JSON.stringify(
        JSON.parse(Buffer.from(payResp, "base64").toString()),
        null,
        2,
      ).slice(0, 800),
    );
  }
}

const [cmd] = process.argv.slice(2);
if (cmd === "pull") await cmdPull();
else if (cmd === "auth") await cmdAuth();
else if (cmd === "pay-testnet") await cmdPayTestnet();
else if (cmd === "pay-verdict") await cmdPayVerdict();
else if (cmd === "twa-mainnet") await cmdTwaMainnet();
else {
  console.log("commands: pull | auth | pay-testnet | pay-verdict | twa-mainnet");
  process.exit(1);
}
