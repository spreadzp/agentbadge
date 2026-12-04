# AgentBadge Scripts

Utility scripts for the AgentBadge server.

## scripts/local/ (gitignored)

Put ad-hoc ops/dogfood scripts that run next to real credentials in
`scripts/local/` — it is gitignored and never pushed. Committed scripts
must read secrets from `process.env`; the pre-commit hook scans staged
files for key patterns and blocks likely leaks (`secret-scan:allow`
inline marker for manually reviewed public identifiers/test fixtures).

## Hook and secret-scan checks

- `bun run test:secret-scan` — fixture corpus for the canonical scanner in
  `scripts/lib/secret-scan.sh`. True secrets must be blocked; public tx/artifact
  digests, signer identifiers, and non-seed project markers must pass.
- `bun run setup:hooks` — sets `core.hooksPath=.githooks` for a fresh clone and
  then validates the setup.
- `bun run check:hooks` — verifies `core.hooksPath=.githooks` and fails on a
  divergent stale `.git/hooks/pre-commit` copy.

## sign-transaction.ts

Standalone CLI for signing frozen Hedera transactions locally. No network calls — private key never leaves the machine.

### Usage

```bash
# DER-encoded key (default)
bun scripts/sign-transaction.ts --tx-bytes <BASE64> --key 302e020100300506032b657004220420...

# Hex key (0x-prefixed ECDSA)
bun scripts/sign-transaction.ts --tx-bytes <BASE64> --key 0xabc123... --key-type hex

# DER key with explicit type
bun scripts/sign-transaction.ts --tx-bytes <BASE64> --key 302e... --key-type der
```

### Output

```json
{
  "signature": "[\"base64sig...\"]",
  "publicKey": "302a300506032b6570032100..."
}
```

- `signature`: JSON-encoded array of base64 strings (compatible with `complete_task` MCP tool)
- `publicKey`: DER-encoded public key string

### Compile to binary

```bash
bun build scripts/sign-transaction.ts --compile --outfile agentgate-sign
./agentgate-sign --tx-bytes <BASE64> --key <KEY>
```

### Integration with complete_task

1. Call `POST /market/tasks/:id/prepare-payment` to get `txBytes`
2. Sign locally: `bun scripts/sign-transaction.ts --tx-bytes <TX_BYTES> --key <PRIVATE_KEY>`
3. Submit: `POST /market/tasks/:id/complete` with `{ signature, publicKey }` from step 2
