export const ENDPOINT = (process.env.ENDPOINT ?? "https://agentbadge.xyz").replace(/\/$/, "");
export const SKU_PATH = process.env.HEDERA_SKU_PATH ?? "/api/v1/hedera-commerce/market-feed";
export const SKU_URL = `${ENDPOINT}${SKU_PATH}`;

export function decodeHeaderJson<T>(header: string): T {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as T;
}

export function hashscanTransactionUrl(transactionId: string): string {
  const normalized = transactionId
    .replace("@", "-")
    .replace(/\.(\d{9})(?:-\d+)?$/, "-$1");
  return `https://hashscan.io/testnet/transaction/${normalized}`;
}

export function tinybarsToHbar(tinybars: string): string {
  return (Number(tinybars) / 100_000_000).toString();
}

export interface PaymentRequirements {
  accepts?: Array<{
    scheme: string;
    network: string;
    asset: string;
    amount: string;
    payTo: string;
    maxTimeoutSeconds?: number;
    extra?: Record<string, unknown>;
  }>;
}

export async function probeUnpaid(url: string) {
  const res = await fetch(url);
  const header = res.headers.get("PAYMENT-REQUIRED");
  return { status: res.status, header };
}

export function printAccept(accept: NonNullable<PaymentRequirements["accepts"]>[number]) {
  console.log(`  scheme:    ${accept.scheme}`);
  console.log(`  network:   ${accept.network}`);
  console.log(`  asset:     ${accept.asset} (native HBAR)`);
  console.log(`  amount:    ${accept.amount} tinybars = ${tinybarsToHbar(accept.amount)} HBAR`);
  console.log(`  payTo:     ${accept.payTo}`);
  console.log(`  feePayer:  ${String(accept.extra?.feePayer ?? "missing")} (Blocky402 facilitator subsidizes the tx fee)`);
}

export function findHbarAccept(required: PaymentRequirements) {
  return required.accepts?.find(
    (entry) => entry.scheme === "exact" && entry.network === "hedera:testnet" && entry.asset === "0.0.0",
  );
}
