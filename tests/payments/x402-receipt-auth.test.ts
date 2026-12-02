/** SLICE-282-3: receipt-pull auth matrix — EIP-712/191 verification,
 *  replay resistance, uniform non-disclosing failures. Split from
 *  x402-receipt-pull.test.ts under the 5k-token cap. */
import { describe, it, expect } from "vitest";

import {
  authHeader,
  b64url,
  buyer,
  mkApp,
  ORIGIN,
  pull,
  q,
  stranger,
} from "./x402-receipt-testkit";

describe("x402-receipt auth", () => {
  it("accepts an EIP-712 signed auth (EOA)", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q());
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
  });

  it("accepts EIP-191 personal_sign over canonical JSON", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q(), { mode: "191" });
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
  });

  it("rejects expired / future / over-wide windows", async () => {
    const { app } = mkApp();
    const now = Math.floor(Date.now() / 1000);
    for (const opts of [
      { expiresAt: now - 1 },
      { issuedAt: now + 120 },
      { issuedAt: now - 400, expiresAt: now + 60 },
    ]) {
      const h = await authHeader(buyer, q(), opts);
      expect((await pull(app, {}, h)).status).toBe(401);
    }
  });

  it("rejects a stranger signature and an origin-bound mismatch", async () => {
    const { app } = mkApp();
    expect(
      (await pull(app, {}, await authHeader(stranger, q()))).status,
    ).toBe(401);
    expect(
      (
        await pull(app, {}, await authHeader(buyer, q(), { origin: "http://evil.example" }))
      ).status,
    ).toBe(401);
  });

  it("rejects ERC-6492 wrapped signatures as unsupported_wallet", async () => {
    const { app } = mkApp();
    const sig = `0x${"11".repeat(65)}${"6492".repeat(16)}`;
    const h = b64url({
      issuedAt: Math.floor(Date.now() / 1000) - 5,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      challenge: null,
      signature: sig,
    });
    expect((await pull(app, {}, h)).status).toBe(401);
  });

  it("rejects replay — same sigHash consumed once", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q());
    expect((await pull(app, {}, h)).status).toBe(200);
    expect((await pull(app, {}, h)).status).toBe(401);
  });

  it("uniform bodies never echo internals", async () => {
    const { app } = mkApp();
    const noHeader = await pull(app, {});
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toEqual({ error: "unauthorized" });
    const badQuery = await app.fetch(
      new Request(`${ORIGIN}/.well-known/x402-receipt?network=x`),
    );
    expect(badQuery.status).toBe(400);
    expect(await badQuery.json()).toEqual({ error: "invalid_request" });
  });
});

