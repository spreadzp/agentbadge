#!/usr/bin/env bash
#
# Set Fly.io secrets from local .env file.
#
# Usage:
#   chmod +x scripts/set-fly-secrets.sh
#   ./scripts/set-fly-secrets.sh
#
# Reads .env, extracts only the variables needed for production,
# and calls `flyctl secrets set` for each one.
#
# Safety:
# - Never prints secret values to terminal
# - Only exports whitelisted variables (not all .env entries)
# - Validates that flyctl is installed and authenticated
# - Validates that .env exists and has all required keys

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/../.env"

# ── Whitelist of secrets to push to Fly.io ───────────────────────────
SECRETS=(
  BASE_URL
  HEDERA_NETWORK
  HEDERA_OPERATOR_ID
  HEDERA_OPERATOR_KEY
  PASSPORT_TOKEN_ID
  AUDIT_TOPIC_ID
  DIRECTORY_TOPIC_ID
  x402_FACILITATOR_URL
  x402_FEE_PAYER
  x402_TREASURY
  IPFS_API_KEY
  IPFS_API_SECRET
  PLAUSIBLE_ENABLED
  PLAUSIBLE_DOMAIN
  GA4_ENABLED
  GA4_MEASUREMENT_ID
  GOOGLE_SITE_VERIFICATION
  TELEGRAM_BOT_TOKEN
  TELEGRAM_CHAT_ID
  L402_ROOT_KEY
  L402_TEST_MODE
  L402_AMOUNT_SATS
  L402_NODE_PUBKEY
  STRIPE_SECRET_KEY
  STRIPE_WEBHOOK_SECRET
  STRIPE_PUBLISHABLE_KEY
  PUBLIC_BASE_URL
  # Devin PR#3: HMAC key for stateless trust challenge tokens — required in
  # production, rotating it invalidates outstanding challenge tokens.
  TRUST_CHALLENGE_SECRET
)

# Optional secrets (set if present in .env, skip silently if missing)
OPTIONAL_SECRETS=(
  # SENTRY_DSN intentionally NOT pushed — inactive keys, initSentry no-ops without it.
  # SOURCE_COMMIT/BUILD_DATE intentionally NOT pushed — build-time metadata comes
  # from deploy.sh --build-arg → image ENV; stale .env values shadow fresh builds.
  ATTESTCOIN_ENABLED
  TASK_ESCROW_SEPOLIA_ADDR
  TASK_MARKETPLACE_ASC_ADDR
  TASK_STATE_ADDR
  SEPOLIA_RPC_URL
  CREDITCOIN_RPC_URL
  ATTESTCOIN_PROVER_URL
  KEEPERHUB_API_KEY
  KEEPERHUB_WEBHOOK_KEY
  KEEPERHUB_API_BASE_URL
  KEEPERHUB_MCP_SERVER_URL
  KEEPERHUB_WORKFLOW_RECORD_SCAN
  KEEPERHUB_WORKFLOW_MINT_PASSPORT
  KEEPERHUB_WORKFLOW_NOTIFY
  KEEPERHUB_REGISTRY_ADDRESS
  KEEPERHUB_BADGE_ADDRESS
  BASE_PASSPORT_NFT
  BASE_ESCROW_ADDRESS
  BASE_USDC_ADDRESS
  BASE_EVENT_LOG_ADDRESS
  DATABASE_ENABLED
  DATABASE_URL
  # DIRECT_URL is migration-only (release_command); runtime db.ts uses
  # DATABASE_URL. Fly secrets are app-wide, so the release machine cannot
  # receive it without the app technically having it too — but it must stay
  # set or release_command falls back to the pooled/proxy URL. It is usually
  # managed from packages/database/.env.deployer rather than server .env.
  DIRECT_URL

  # ── bStock delta tracker (EPIC-141) ──
  BSTOCK_ENABLED
  BSTOCK_FEED_ENABLED
  BSTOCK_SERVICE_ID
  BSTOCK_SELLER_PASSPORT_ID
  BSTOCK_PRICE_USD
  BSTOCK_PASS_DURATION_SEC
  BSTOCK_RATE_LIMIT_PER_MIN
  BSTOCK_MAX_SSE_CONNECTIONS
  BSTOCK_TG_PUSH_ENABLED
  MCP_AGENT_TOKENS
  FINNHUB_API_KEY
  ALPACA_API_KEY
  ALPACA_API_SECRET
  TELEGRAM_BOT_BSTOK_TOKEN
  # SLICE-234-22: webhook secret-token guard on /telegram/* (must match
  # secret_token passed to Telegram setWebhook)
  TELEGRAM_WEBHOOK_SECRET
  X402_PAY_TO
  X402_USDC_ADDRESS
  X402_FACILITATOR_URL
  # ── Hedera x402 commerce (EPIC-283) ──
  X402_HEDERA_ENABLED
  HEDERA_X402_NETWORK
  HEDERA_X402_FACILITATOR_URL
  HEDERA_X402_PAYTO
  HEDERA_X402_ASSET
  HEDERA_X402_PRICE_ATOMIC
  # ── Circle payments section gate (EPIC-129/151) ──
  CIRCLE_PAYMENTS_ENABLED
  CIRCLE_SELLER_ADDRESS
  CIRCLE_ARC_ENABLED
  CIRCLE_ESCROW_ENABLED
  CIRCLE_GATEWAY_ENABLED
  CIRCLE_IDENTITY_ENABLED
  CIRCLE_PLATFORM_FEE_BPS
  CIRCLE_TREASURY_ADDRESS
  ARC_PRIVATE_KEY
  # ── Arc mainnet x402 + attestation (EPIC-151) ──
  BSTOCK_ARC_NETWORK
  BSTOCK_NFT
  ATTESTATION_X402_ENABLED
  ATTESTATION_X402_PRICE_USD
  ATTESTATION_X402_PAY_TO
  ARC_MAINNET_ENABLED
  ARC_MAINNET_RPC_URL
  ARC_VENUE_ENABLED
  ARC_NETWORK
  ARC_ATTESTATION_ENABLED
  ARC_CHAIN_ID
  ARC_RPC_URL
  ARC_EXPLORER_URL
  ARC_ORACLE_AGENT_ID
  # EPIC-173 canonical split — ARC_EVALUATOR_KEY removed in 173-3 cutover;
  # set the two dedicated authorities instead.
  ARC_SETTLE_KEY
  ARC_OPS_KEY
  # ── Signer-service (EPIC-173/SLICE-173-2) — socket backend opts ──
  # SIGNER_KEY falls back to ARC_SETTLE_KEY; leave SIGNER_KEY unset.
  SIGNER_BACKEND
  SIGNER_SOCKET_PATH
  SIGNER_ALLOW_TO
  SIGNER_MAX_GAS
  SIGNER_RPC_URL
  # ── EaaS eval surface (EPIC-173 dogfood → prod) ──
  ARC_EAAS_ENABLED
  ARC_VERDICT_SIGNER_KEY
  # EPIC-240 synthetic DEVIN-TEST measurement device (test-only key; address
  # is in the reviewed device registry, private key never enters git)
  DEVIN_TEST_MEASUREMENT_DEVICE_KEY
  ACCESS_PASS_MINTER_KEY
  # ── ERC-8004 canonical registration (EPIC-194) ──
  ERC8004_CHAIN_ID
  ERC8004_REGISTRY
  ERC8004_AGENT_ID
  EVM_PASSPORT_NFT_ADDRESS
  # ── Scan packs x402 pricing gate (EPIC-136, SLICE-136-1) ──
  SCAN_PACKS_ENABLED
  SCAN_PACK_PRICING_ENABLED
  SCAN_PRICE_LIGHT
  SCAN_PRICE_MEDIUM
  SCAN_PRICE_HEAVY
  # .env keeps BSTOK-infix names; pushed under canonical names via SECRET_RENAME
  BINANCE_BSTOK_API_KEY
  BINANCE_BSTOK_API_SECRET
  # ── FX Delta engine + premium x402 gate (EPIC-191) ──
  FXDELTA_ENABLED
  FXDELTA_PAY_TO
  FXDELTA_PRICE_USD
  FXDELTA_RATE_LIMIT_PER_MIN
  FXDELTA_MAX_SSE
  FXDELTA_TG_PUSH_ENABLED
  FXDELTA_ANCHOR_RETRY_MS
  FXDELTA_AGENT_TOKENS
  FXDELTA_PUBLIC_URL
  SELLER_PRIVATE_KEY
  SELLER_ADDRESS
  ATTRIBUTION_CODE
  CELO_RPC_URL
  CELO_CHAIN_ID
  FXDELTA_DATA_RPC_URL
  FXDELTA_DATA_CHAIN_ID
  CELO_POLL_MS
  X402_MODE
  FX_PROVIDERS
  FX_TTL_MS
  TELEGRAM_BOT_FXDELTA_TOKEN
  # ── Cache layer (EPIC-144/145) ──
  CACHE_ENABLED
  CACHE_BACKEND
  CACHE_URL
  CACHE_TOKEN
)

# .env name → Fly secret name (when they differ)
declare -A SECRET_RENAME=(
  [BINANCE_BSTOK_API_KEY]="BINANCE_API_KEY"
  [BINANCE_BSTOK_API_SECRET]="BINANCE_API_SECRET"
)

# ── Colors ───────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[info]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[warn]${NC}  $*"; }
error() { echo -e "${RED}[error]${NC} $*"; exit 1; }

# ── Pre-flight checks ────────────────────────────────────────────────

# Add flyctl to PATH if installed in default location
export PATH="$HOME/.fly/bin:$PATH"

command -v flyctl >/dev/null 2>&1 || error "flyctl not found. Install: curl -L https://fly.io/install.sh | sh"

flyctl auth whoami >/dev/null 2>&1 || error "Not authenticated. Run: flyctl auth login"

[ -f "$ENV_FILE" ] || error ".env not found at: $ENV_FILE"

# ── Parse .env (strip quotes, ignore comments and empty lines) ───────

parse_env() {
  local file="$1"
  # Read line by line, skip comments (#) and empty lines
  while IFS='=' read -r key value || [ -n "$key" ]; do
    # Skip comments and empty lines
    [[ "$key" =~ ^[[:space:]]*# ]] && continue
    [[ -z "$key" ]] && continue
    # Trim whitespace
    key="$(echo "$key" | xargs)"
    # Skip if value is empty
    [[ -z "$value" ]] && continue
    # Strip surrounding quotes (single or double)
    value="${value#\"}"
    value="${value%\"}"
    value="${value#\'}"
    value="${value%\'}"
    # Trim trailing whitespace/CR
    value="$(echo "$value" | tr -d '\r' | xargs)"
    # Export for flyctl
    export "$key=$value"
  done < "$file"
}

info "Parsing .env..."
parse_env "$ENV_FILE"

# Secondary source: the fx-delta engine/seller keys live in the sibling
# celo-fx-delta repo (.env, chmod 600). Optional — only merged when present.
FXDELTA_ENV_FILE="${SCRIPT_DIR}/../../../celo-fx-delta/.env"
if [ -f "$FXDELTA_ENV_FILE" ]; then
  info "Merging fx-delta env: $FXDELTA_ENV_FILE"
  parse_env "$FXDELTA_ENV_FILE"
fi

# Migration-only DIRECT_URL canonical source is packages/database/.env.deployer.
# Load only that one key (never echo it); do not overlay the whole deployer env.
if [ -z "${DIRECT_URL:-}" ]; then
  dir="${SCRIPT_DIR}/.."
  for _ in 1 2 3 4 5; do
    candidate="$dir/packages/database/.env.deployer"
    if [ -f "$candidate" ]; then
      line="$(grep -E '^DIRECT_URL=' "$candidate" | head -1 || true)"
      if [ -n "$line" ]; then
        value="${line#DIRECT_URL=}"
        value="${value%\r}"
        value="${value#\"}"
        value="${value%\"}"
        value="${value#'}"
        value="${value%'}"
        export DIRECT_URL="$value"
        info "Optional: DIRECT_URL loaded from packages/database/.env.deployer"
      fi
      break
    fi
    dir="$(dirname "$dir")"
  done
fi

# ── Guard: never push a local DB URL over the production one ─────────

if [[ "${DATABASE_URL:-}" =~ @(localhost|127\.0\.0\.1)[:/] ]]; then
  error "DATABASE_URL in .env points to localhost — refusing to push it to Fly. Remove DATABASE_URL from .env (or drop it from the push list) and re-run."
fi
if [[ "${DIRECT_URL:-}" =~ @(localhost|127\.0\.0\.1)[:/] ]]; then
  error "DIRECT_URL points to localhost — refusing to push it to Fly. Use the fly internal/direct URL from packages/database/.env.deployer."
fi

# ── Validate all required keys are present ────────────────────────────

missing=0
for key in "${SECRETS[@]}"; do
  if [ -z "${!key:-}" ]; then
    warn "Missing: $key"
    missing=$((missing + 1))
  fi
done

if [ "$missing" -gt 0 ]; then
  error "$missing required secret(s) missing from .env. Fix and re-run."
fi

info "All ${#SECRETS[@]} required secrets found in .env."

# Report optional secrets
for key in "${OPTIONAL_SECRETS[@]}"; do
  if [ -n "${!key:-}" ]; then
    info "Optional: $key found"
  else
    warn "Optional: $key not set (skipped)"
  fi
done

# ── Confirm before pushing ────────────────────────────────────────────

echo ""
echo "About to set these secrets on Fly.io:"
for key in "${SECRETS[@]}"; do
  echo "  - $key (required)"
done
for key in "${OPTIONAL_SECRETS[@]}"; do
  if [ -n "${!key:-}" ]; then
    echo "  - $key (optional, present)"
  fi
done
echo ""
read -rp "Proceed? (yes/no): " confirm
[[ "$confirm" == "yes" ]] || { echo "Aborted."; exit 0; }

# ── Push secrets to Fly.io ────────────────────────────────────────────

info "Setting secrets on Fly.io..."
echo ""

# Required secrets
for key in "${SECRETS[@]}"; do
  value="${!key}"
  fly_key="${SECRET_RENAME[$key]:-$key}"
  # Use --stage to batch all secrets in one deployment
  if flyctl secrets set --stage "$fly_key=$value" 2>/dev/null; then
    info "  ✓ $fly_key"
  else
    # Fallback: without --stage (immediate)
    if flyctl secrets set "$fly_key=$value" 2>/dev/null; then
      info "  ✓ $fly_key (immediate)"
    else
      error "  ✗ Failed to set $fly_key"
    fi
  fi
done

# Optional secrets (only if present)
for key in "${OPTIONAL_SECRETS[@]}"; do
  if [ -z "${!key:-}" ]; then
    warn "  ○ $key skipped (not set)"
    continue
  fi
  value="${!key}"
  fly_key="${SECRET_RENAME[$key]:-$key}"
  if flyctl secrets set --stage "$fly_key=$value" 2>/dev/null; then
    info "  ✓ $fly_key (optional)"
  else
    if flyctl secrets set "$fly_key=$value" 2>/dev/null; then
      info "  ✓ $fly_key (optional, immediate)"
    else
      warn "  ✗ Failed to set $fly_key (optional, skipped)"
    fi
  fi
done

echo ""
info "All secrets staged. Deploy to apply:"
echo ""
echo "  bash scripts/deploy.sh"
echo ""
