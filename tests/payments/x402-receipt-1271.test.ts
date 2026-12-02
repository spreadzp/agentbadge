/** SLICE-282-3: ERC-1271 contract-wallet leg — real anvil fixture
 *  contract (C5 — no mocks for contract wallets). Split from
 *  x402-receipt-pull.test.ts under the 5k-token cap. */
import { describe, it, expect, afterAll } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  type Abi,
} from "viem";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

import { createViemAuthChain } from "../../src/server/lib/x402-receipt/chain";
import { authHeader, buyer, mkApp, pull, q } from "./x402-receipt-testkit";

// ---------- ERC-1271 contract wallet — real anvil fixture (C5) ----------

const ANVIL_BIN = `${process.env.HOME}/.foundry/bin/anvil`;
const ANVIL_PORT = 18641;
const ANVIL_RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const ANVIL_CHAIN_ID = 31337;
const ANVIL_NET = `eip155:${ANVIL_CHAIN_ID}`;
// anvil account #0 — deployer only, NOT the payer.
const DEPLOYER_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // secret-scan:allow: anvil well-known test key

const TEST1271_ABI: Abi = [
  {
    type: "constructor",
    inputs: [{ name: "s", type: "address" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
];

// solc 0.8.x --bin output for tests/fixtures/Test1271.sol (contract
// source documented in this file's header comment; bytecode is a
// fixture artifact, regeneration: `solc --bin`).
const TEST1271_BIN =
  "0x60a0604052348015600e575f5ffd5b506040516102f63803806102f6833981016040819052602b91603b565b6001600160a01b03166080526066565b5f60208284031215604a575f5ffd5b81516001600160a01b0381168114605f575f5ffd5b9392505050565b6080516102736100835f395f8181606e015260e401526102735ff3fe608060405234801561000f575f5ffd5b5060043610610034575f3560e01c80631626ba7e14610038578063238ac93314610069575b5f5ffd5b61004b610046366004610180565b6100a8565b6040516001600160e01b031990911681526020015b60405180910390f35b6100907f000000000000000000000000000000000000000000000000000000000000000081565b6040516001600160a01b039091168152602001610060565b60208181015160408084015160608086015183515f80825296810180865289905290861a938101849052908101849052608081018290529091907f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03169060019060a0016020604051602081039080840390855afa158015610133573d5f5f3e3d5ffd5b505050602060405103516001600160a01b031614610159576001600160e01b0319610162565b630b135d3f60e11b5b9695505050505050565b634e487b7160e01b5f52604160045260245ffd5b5f5f60408385031215610191575f5ffd5b82359150602083013567ffffffffffffffff8111156101ae575f5ffd5b8301601f810185136101be575f5ffd5b803567ffffffffffffffff8111156101d8576101d861016c565b604051601f8201601f19908116603f0116810167ffffffffffffffff811182821017156102075761020761016c565b60405281815282820160200187101561021e575f5ffd5b816020840160208301375f60208383010152809350505050925092905056fea264697066735822122019ed3e76b80391af90d4f94fbdf0a9da4fe8e5be06a33e955dbf12c2c64ea42d64736f6c63430008220033" as `0x${string}`;

const anvilAvailable = existsSync(ANVIL_BIN);
let anvil: ChildProcess | null = null;

afterAll(() => {
  anvil?.kill("SIGKILL");
  anvil = null;
});

describe.skipIf(!anvilAvailable)("x402-receipt ERC-1271 (anvil)", () => {
  it("contract-wallet pull verifies via isValidSignature", async () => {
    anvil = spawn(ANVIL_BIN, ["--port", String(ANVIL_PORT), "--silent"], {
      stdio: "ignore",
    });
    const pub = createPublicClient({ transport: http(ANVIL_RPC) });
    const deployer = privateKeyToAccount(DEPLOYER_KEY);
    const wallet = createWalletClient({
      account: deployer,
      transport: http(ANVIL_RPC),
      chain: { id: ANVIL_CHAIN_ID, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [ANVIL_RPC] } } },
    });
    // wait for anvil
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // Deploy the fixture contract — signer = buyer EOA.
    const hash = await wallet.deployContract({
      abi: TEST1271_ABI,
      bytecode: TEST1271_BIN,
      args: [buyer.address],
      account: deployer,
      chain: wallet.chain,
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    const contractAddr = receipt.contractAddress!;
    expect(receipt.status).toBe("success");

    // Sanity: an empty sig is rejected by the contract over a real
    // eth_call (ecrecover fails → 0xffffffff, not the magic).
    const digest = createHash("sha256").update("x").digest("hex");
    const data = encodeFunctionData({
      abi: TEST1271_ABI,
      functionName: "isValidSignature",
      args: [`0x${digest}` as `0x${string}`, "0x"],
    });
    const raw = await pub.call({ to: contractAddr, data });
    expect(raw.data?.startsWith("0xffffffff")).toBe(true);

    // Pull as the contract wallet — authChain does the real eth_call.
    const { app } = mkApp({
      chainCaip2: ANVIL_NET,
      chain: {
        authorizationState: async () => "unused" as const,
        settlementEvidence: async () => null,
        receiptStatus: async () => null,
      },
      authChain: createViemAuthChain({ client: pub }),
    });
    const cq = q({ network: ANVIL_NET, payer: contractAddr.toLowerCase() });
    const h = await authHeader(buyer, cq);
    const r = await pull(app, cq, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
    expect(r.body.payer).toBe(contractAddr.toLowerCase());
  }, 30_000);
});
