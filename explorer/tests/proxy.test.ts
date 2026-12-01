/**
 * SLICE-268-08 (M-6) — the same-origin proxy is a bounded relay, not
 * a general tunnel: explicit path allow-list, traversal/encoded
 * segments refused, response headers through a whitelist (set-cookie,
 * content-encoding, non-JSON content-types never land on this origin).
 */
import { describe, expect, it } from "vitest";
import {
  downstreamHeaders,
  isAllowedExplorerPath,
} from "../lib/proxy";

describe("isAllowedExplorerPath — allow-list, not a relay", () => {
  it("the three resource families pass", () => {
    for (const p of [
      "/api/explorer/worlds",
      "/api/explorer/worlds/testnet-world",
      "/api/explorer/maps/pof-map",
      "/api/explorer/maps/pof-map/processes",
      "/api/explorer/processes/dogfood-1",
      "/api/explorer/processes/x/timeline",
    ]) {
      expect(isAllowedExplorerPath(p), p).toBe(true);
    }
  });

  it("everything outside the families is refused", () => {
    for (const p of [
      "/api/explorer/admin",
      "/api/explorer/internal/state",
      "/api/other/worlds",
      "/api/explorer",
      "/api/explorer/",
      "/api/explorer/worlds/../../secret",
      "/api/explorer/worlds/%2e%2e/secret",
      "/api/explorer/worlds/./x",
      "/api/explorer/worlds/%252f",
    ]) {
      expect(isAllowedExplorerPath(p), p).toBe(false);
    }
  });
});

describe("downstreamHeaders — whitelist relay only", () => {
  it("relays etag/cache-control/retry-after/json content-type", () => {
    const up = new Headers({
      etag: '"v42"',
      "cache-control": "no-store",
      "retry-after": "5",
      "content-type": "application/json; charset=utf-8",
      "set-cookie": "session=evil; HttpOnly",
      "content-encoding": "gzip",
      "x-powered-by": "upstream",
    });
    const out = downstreamHeaders(up);
    expect(out.get("etag")).toBe('"v42"');
    expect(out.get("cache-control")).toBe("no-store");
    expect(out.get("retry-after")).toBe("5");
    expect(out.get("content-type")).toContain("json");
    // never relayed: upstream cookies, transfer encoding, misc headers
    expect(out.get("set-cookie")).toBeNull();
    expect(out.get("content-encoding")).toBeNull();
    expect(out.get("x-powered-by")).toBeNull();
    // nosniff is always pinned
    expect(out.get("x-content-type-options")).toBe("nosniff");
  });

  it("non-JSON content-type is stripped — no same-origin HTML", () => {
    const out = downstreamHeaders(
      new Headers({ "content-type": "text/html" }),
    );
    expect(out.get("content-type")).toBeNull();
  });
});
