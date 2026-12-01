/** 237-10 N-41/N-51: an overall deadline for the chain lookup — a
 *  hanging mirror/RPC must not pin the in-flight slot forever; the
 *  timer clears in finally so the loser can't leak a pending 30s
 *  handle (the process would linger and each retry stacked another). */
export const LOOKUP_TIMEOUT_MS = 30_000;
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error("findAnchor timed out")), ms);
    t.unref?.(); // a lone timer must not keep the process alive
  });
  return Promise.race([p, deadline]).finally(() => {
    if (t !== undefined) clearTimeout(t);
  });
}
