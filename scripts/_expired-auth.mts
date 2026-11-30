import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
const env: Record<string,string> = {};
for (const l of readFileSync("/mnt/new-storage/projects/my/agents-ai/hedera/hackathon/agents/hermes-buyer/.env","utf8").split("\n")) {
  const m = l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/); if (m) env[m[1]]=m[2].trim().replace(/^["']|["']$/g,"");
}
const acct = privateKeyToAccount(env.AGENT_PRIVATE_KEY as `0x${string}`);
const now = Math.floor(Date.now()/1000);
const z32 = `0x${"0".repeat(64)}` as const;
const message = {
  origin: "https://agentbadge.xyz", network: "eip155:5042",
  payer: acct.address.toLowerCase() as `0x${string}`,
  nonce: process.argv[2] as `0x${string}`, tx: z32,
  issuedAt: BigInt(now-600), expiresAt: BigInt(now-300), challenge: z32,
};
const sig = await acct.signTypedData({
  domain: { name: "x402 receipt pull", version: "1", chainId: 5042 },
  types: { ReceiptPull: [
    {name:"origin",type:"string"},{name:"network",type:"string"},{name:"payer",type:"address"},
    {name:"nonce",type:"bytes32"},{name:"tx",type:"bytes32"},{name:"issuedAt",type:"uint64"},
    {name:"expiresAt",type:"uint64"},{name:"challenge",type:"bytes32"}]},
  primaryType: "ReceiptPull", message });
const auth = Buffer.from(JSON.stringify({issuedAt:now-600,expiresAt:now-300,challenge:null,signature:sig})).toString("base64").replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
console.log(auth);
