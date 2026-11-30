/**
 * SLICE-245-9 (EPIC-245, audit M-7): shared echo/error sanitizer.
 * Text that reaches the journal (lastError) or an API response must
 * be bounded, control-char free, and carry no URLs or credential-ish
 * query params — a raw client/RPC error can embed endpoints and
 * tokens.
 */
const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const URL_RE = /https?:\/\/\S+/gi;
const TOKENISH_RE = /([?&](?:token|key|secret|sig|signature|apikey|api_key|_rpc_token)=)[^\s&]+/gi;

export const sanitizeEcho = (s: string, n = 400): string =>
  s
    .replace(ECHO_BAD, "")
    .replace(TOKENISH_RE, "$1[redacted]")
    .replace(URL_RE, "[url]")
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
