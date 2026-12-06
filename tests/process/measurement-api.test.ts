/** SLICE-240-1 HTTP route tests — auth, caps, error shape, artifact read. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import {
  InMemoryArtifactStore,
  InMemoryAssetStore,
  InMemoryMeasurementIngestStore,
  type ArtifactStore,
  type AssetStore,
  type MeasurementIngestInsert,
  type MeasurementIngestStore,
} from "@agentbadge/database";

import {
  configureAgentAuthForTesting,
  resetAgentAuthForTesting,
} from "../../src/server/middleware/agent-auth";
import {
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
} from "../../src/server/lib/process/measurement/canonical";
import { MEASUREMENT_ERROR } from "../../src/server/lib/process/measurement/types";
import {
  createMeasurementRoutes,
  MEASUREMENT_BODY_CAP_BYTES,
} from "../../src/server/routes/measurements/measurements-api";
import {
  measurementDevice,
  measurementFixture,
  registerMeasurementAsset,
  signedTransportHeaders,
  signMeasurement,
  unsignedMeasurement,
  type MeasurementFixture,
} from "./measurement-test-utils";

interface RouteHarness {
  app: ReturnType<typeof createMeasurementRoutes>;
  stores: {
    artifacts: ArtifactStore;
    measurementIngests: MeasurementIngestStore;
    assets: AssetStore;
  };
  fixture: MeasurementFixture;
  tenant: string;
}

function harness(
  label: string,
  registry = true,
  measurementIngests?: MeasurementIngestStore,
): RouteHarness {
  const fixture = measurementFixture(label);
  const tenant = `tenant-route-${label}-${Date.now()}`;
  const stores = {
    artifacts: new InMemoryArtifactStore(),
    measurementIngests: measurementIngests ?? new InMemoryMeasurementIngestStore(),
    assets: new InMemoryAssetStore(),
  };
  const app = createMeasurementRoutes({
    artifacts: stores.artifacts,
    ingest: {
      artifacts: stores.artifacts,
      measurementIngests: stores.measurementIngests,
      assets: stores.assets,
      registry: registry ? [fixture.registryRecord] : [],
      tenant,
      now: () => new Date("2026-12-02T14:30:01.120Z"),
    },
  });
  return { app, stores, fixture, tenant };
}

function countingMeasurementIngestStore(inner: MeasurementIngestStore) {
  const inserts: MeasurementIngestInsert[] = [];
  const store: MeasurementIngestStore = {
    insertMeasurementIngest: async (input, options) => {
      inserts.push(input);
      return inner.insertMeasurementIngest(input, options);
    },
    getByIngestId: (ingestId) => inner.getByIngestId(ingestId),
    findAcceptedByArtifactDigest: (artifactDigest) =>
      inner.findAcceptedByArtifactDigest(artifactDigest),
    getLatestAcceptedSequence: (key) => inner.getLatestAcceptedSequence(key),
    listBySequenceKey: (key) => inner.listBySequenceKey(key),
    visibleWatermarkSeq: () => inner.visibleWatermarkSeq(),
        listRowsUpToWatermark: async () => [],
  };
  return { store, inserts };
}

async function postMeasurement(
  app: RouteHarness["app"],
  body: string,
  account = measurementDevice,
) {
  const headers = await signedTransportHeaders(
    account,
    "POST",
    "/api/v1/measurements",
    body,
  );
  return app.request("/api/v1/measurements", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  });
}

describe("measurement ingest HTTP API", () => {
  beforeEach(() => {
    configureAgentAuthForTesting({
      verifier: (wallet, message, signature) =>
        verifyMessage({
          address: wallet as `0x${string}`,
          message,
          signature: signature as `0x${string}`,
        }),
    });
  });
  afterEach(() => resetAgentAuthForTesting());

  it("valid signed observation → 201, artifact retrievable byte-exact, replay → 200 duplicate", async () => {
    const h = harness("happy");
    await registerMeasurementAsset(h.stores.assets, h.fixture, h.tenant);
    const signed = await signMeasurement(
      unsignedMeasurement(h.fixture, 1),
      h.fixture.account,
    );
    const body = JSON.stringify(signed);

    const res = await postMeasurement(h.app, body, h.fixture.account);
    expect(res.status).toBe(201);
    const accepted = (await res.json()) as {
      ok: boolean;
      duplicate: boolean;
      artifactDigest: string;
      receivedAt: string;
      assessedTrustLevel: string;
    };
    expect(accepted).toMatchObject({
      ok: true,
      duplicate: false,
      artifactDigest: measurementArtifactHash(signed),
      receivedAt: "2026-12-02T14:30:01.120Z",
      assessedTrustLevel: "SIGNED_DEVICE",
    });

    const artifact = await h.app.request(`/api/v1/artifacts/${accepted.artifactDigest}`);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get("x-artifact-kind")).toBe("measurement-observation/1");
    expect(artifact.headers.get("cache-control")).toContain("immutable");
    const artifactText = await artifact.text();
    expect(artifactText).toBe(measurementArtifactCanonicalJson(signed));
    expect(artifactText).not.toContain("receivedAt");
    expect(JSON.parse(artifactText)).toEqual(signed);

    const replayHeaders = await signedTransportHeaders(
      h.fixture.account,
      "POST",
      "/api/v1/measurements",
      body,
    );
    const replay = await h.app.request("/api/v1/measurements", {
      method: "POST",
      headers: { ...replayHeaders, "content-type": "application/json" },
      body,
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).duplicate).toBe(true);
  });

  it("missing transport auth → 401 before artifact validation", async () => {
    const h = harness("auth");
    const res = await h.app.request("/api/v1/measurements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("MISSING_FIELDS");
  });

  it("invalid transport signature → 401", async () => {
    const h = harness("bad-transport");
    const headers = await signedTransportHeaders(
      h.fixture.account,
      "POST",
      "/api/v1/measurements",
      "{}",
    );
    headers["x-sig"] = "0x12";
    const res = await h.app.request("/api/v1/measurements", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("INVALID_INPUT");
  });

  it("streaming body without content-length is capped before auth buffering", async () => {
    const h = harness("cap-stream");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(" ".repeat(MEASUREMENT_BODY_CAP_BYTES + 1)));
        controller.close();
      },
    });
    const res = await h.app.request("/api/v1/measurements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      // No x-sig headers deliberately: 413 proves bodyLimit ran before auth.
      ...({ duplex: "half" } as { duplex: "half" }),
    });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("malformed JSON → 400 INVALID_JSON after valid transport auth", async () => {
    const h = harness("bad-json");
    const res = await postMeasurement(h.app, "{not-json", h.fixture.account);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });

  it("body over the 64KB measurement cap → 413", async () => {
    const h = harness("cap");
    const body = " ".repeat(MEASUREMENT_BODY_CAP_BYTES + 1);
    const res = await postMeasurement(h.app, body, h.fixture.account);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("measurement endpoint is rate-limited before repeated rejection-audit writes", async () => {
    const counting = countingMeasurementIngestStore(new InMemoryMeasurementIngestStore());
    const h = harness("rate-limit", false, counting.store);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await postMeasurement(h.app, "{}", h.fixture.account);
      statuses.push(res.status);
    }
    expect(statuses).toEqual(Array.from({ length: 12 }, () => 422));
    expect(counting.inserts).toHaveLength(12);

    const thirteenth = await postMeasurement(h.app, "{}", h.fixture.account);
    expect(thirteenth.status).toBe(429);
    expect(counting.inserts).toHaveLength(12);
  });

  it("domain rejection returns stable JSON code, never generic 500", async () => {
    const h = harness("unregistered", false);
    const signed = await signMeasurement(
      unsignedMeasurement(h.fixture, 1),
      h.fixture.account,
    );
    const res = await postMeasurement(h.app, JSON.stringify(signed), h.fixture.account);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe(MEASUREMENT_ERROR.DEVICE_NOT_REGISTERED);
    expect(body.error).toBeTypeOf("string");
  });

  it("artifact read validates digest shape and answers honest 404", async () => {
    const h = harness("artifact-read");
    expect((await h.app.request("/api/v1/artifacts/not-a-digest")).status).toBe(400);
    const missing =
      "0x1111111111111111111111111111111111111111111111111111111111111111";
    const res = await h.app.request(`/api/v1/artifacts/${missing}`);
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("RESOURCE_NOT_FOUND");
  });
});
