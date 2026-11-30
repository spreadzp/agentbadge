/**
 * SLICE-245-9 (EPIC-245, audit M-7 / R2 M-5): shared echo/error
 * sanitizer. Text that reaches the journal (lastError) or an API
 * response must be bounded, control-char free, and carry no URLs,
 * credentials or connection strings — a raw client/RPC/DB error can
 * embed endpoints, DSNs and tokens.
 */
const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
// Any scheme:// URI — postgresql://user:pass@host, redis://, wss://
// leak through an http(s)-only filter (R2 M-5).
const URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/g;
// Percent-encoded URLs — error strings sometimes carry them verbatim.
const ENC_URL_RE = /https?%3A%2F%2F[^\s]+/gi;
// Credential-ish key=value / key: value pairs, query-string or not.
const CRED_RE =
  /(?:[?&\s"']?)(?:token|key|secret|sig|signature|apikey|api_key|_rpc_token|password|passwd|authorization)(?:["']?\s*[:=]\s*["']?)[^\s,&"'}]+/gi;
const BEARER_RE = /bearer\s+[\w.~+/=-]+/gi;
// JWT compact form + bare 64-hex secrets (private keys leak in RPC errors).
const JWT_RE = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}/g;
const HEXKEY_RE = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;
// R5 M-12, R6 M-6: a LABELED 64-hex blob is a tx/block hash — an
// operator-readable anchor, not a secret. Only unlabeled blobs
// redact (private-key risk dominates there). Labels must be whole
// words (\b boundaries, no one-letter label): without them "with ",
// "path ", "length ", "matrix " counted as labels and leaked keys.
const HEX_LABEL_RE =
  /\b(?:txid|txhash|txn|tx|transaction|hash|blockhash|block|digest|receipt|keccak|logid|log)\b\s*[:=#]?\s*["'(\[]?\s*$/i;
const redactHexKey = (m: string, offset: number, whole: string): string => {
  const pre = whole.slice(Math.max(0, offset - 40), offset);
  return HEX_LABEL_RE.test(pre) ? m : "[hex]";
};
// R3 M-8 remainder classes: Basic-auth blobs, PEM armour, and the
// common API-token prefixes (gh*, xox*, sk/pk/rk_, AKIA) — an RPC or
// client error can carry any of them verbatim into lastError/API.
const BASIC_RE = /basic\s+[a-z0-9+/=]{8,}/gi;
const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----/g;
const API_TOKEN_RE =
  /\b(?:AKIA[0-9A-Z]{16}|(?:gh[pousr]|xox[baprs]|sk|pk|rk)_[A-Za-z0-9_-]{10,})\b/g;

export const sanitizeEcho = (s: string, n = 400): string =>
  s
    .replace(ECHO_BAD, "")
    .replace(URL_RE, "[url]")
    .replace(ENC_URL_RE, "[url]")
    .replace(JWT_RE, "[jwt]")
    .replace(BEARER_RE, "Bearer [redacted]")
    .replace(BASIC_RE, "Basic [redacted]")
    .replace(PEM_RE, "[pem]")
    .replace(API_TOKEN_RE, "[token]")
    // R4 audit M-6: redact the WHOLE value after the first separator —
    // the old tail-anchored replace couldn't match values ending in
    // "=" (base64 padding leaked verbatim) and mid-"=" values only
    // redacted their tail ("secret=abc=def" → "secret=abc=[redacted]").
    .replace(CRED_RE, (m) =>
      m.replace(/([:=])\s*["']?[^\s,&"'}]*/, "$1[redacted]"),
    )
    .replace(HEXKEY_RE, redactHexKey)
    .slice(0, n);

/** Bound a JSON-serializable result before it enters the journal. */
export const capJson = <T>(value: T, maxBytes = 16_384): T | { truncated: true } => {
  try {
    const s = JSON.stringify(value ?? null);
    if (s.length <= maxBytes) return value;
  } catch {
    /* unserializable — fall through to truncated marker */
  }
  return { truncated: true };
};
