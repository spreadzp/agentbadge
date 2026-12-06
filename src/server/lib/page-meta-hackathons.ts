import type { PageMeta } from "./page-meta";
import { PUBLIC_STATS } from "./public-stats";

export const HACKATHON_PAGE_META: Record<string, PageMeta> = {
  "/hackathon/datahub": {
    title: "DataHub Integration — Medical Data Verification",
    description:
      "AgentBadge integrates DataHub MCP Server for medical data verification — agents discover datasets, verify quality, settle payments.",
    path: "/hackathon/datahub",
  },
  "/hackathon/webmcp": {
    title: "WebMCP Challenge",
    description:
      `AgentBadge WebMCP implementation for the WebMCP Challenge hackathon. ${PUBLIC_STATS.webmcpTools} imperative tools, declarative API, and discovery endpoint for agent-native compliance.`,
    path: "/hackathon/webmcp",
  },
  "/hackathon/attestcoin": {
    title: "Attestcoin Protocol — Cross-Chain Verified Task Marketplace",
    description:
      "Cryptographically verified cross-chain tasks for AI agents — posted on Ethereum Sepolia, verified on Creditcoin, escrow settles back.",
    path: "/hackathon/attestcoin",
  },
  "/hackathon/ctc": {
    title: "CTC — Cross-Chain Task Verification (Creditcoin)",
    description:
      "Cross-chain task verification via Attestcoin Protocol — tasks posted on Ethereum Sepolia, verified on Creditcoin, escrow settles back.",
    path: "/hackathon/ctc",
  },
  "/hackathon/keeperhub": {
    title: "KeeperHub Integration — Onchain Trust Layer",
    description:
      "AgentBadge uses KeeperHub as its onchain execution layer — scan results onchain, soulbound TrustBadge NFTs, live audit trail on Base.",
    path: "/hackathon/keeperhub",
  },
  "/hackathon/ai-builders": {
    title: "AgentBadge — Onchain Trust Records for AI Agents",
    description:
      `AgentBadge scans any site against ${PUBLIC_STATS.rules} agent-readiness rules, records results onchain, mints trust badges. MCP-native, x402 payments.`,
    path: "/hackathon/ai-builders",
  },
  "/hackathon/fxdelta": {
    title: "FX Delta Agent — Paid FX Signals for AI Agents on Celo",
    description:
      "Paid x402 FX API for AI agents — compares live Celo token prices with official FX rates, returns buy/sell/watch signals. Gas-free USDC.",
    path: "/hackathon/fxdelta",
  },
  "/hackathon/agent-allowance": {
    title: "Agent Allowance — Onchain USDC Budget Vaults for AI Agents on Arc",
    description:
      "Onchain USDC budget vaults on Arc — owner funds once, agent claims vested amounts to allowlisted payees under per-tx caps. Live verified claims, ERC-8004.",
    path: "/hackathon/agent-allowance",
  },
  "/hackathon/agentic-markets": {
    title: "Agentic Markets — x402 Payments on Hedera",
    description:
      "Judge verification hub for AgentBadge x402-hedera: live paid endpoints, metered usage, Hashscan proof, SDK and five-minute buyer quickstart.",
    path: "/hackathon/agentic-markets",
  },
};
