/**
 * SLICE-240-1 service parity — the same measurement ingest behavior over
 * in-memory stores and (when DATABASE_URL is present) PostgreSQL stores.
 */
import { afterAll, describe, expect } from "vitest";
import {
  createDatabase,
  InMemoryArtifactStore,
  InMemoryAssetStore,
  InMemoryMeasurementIngestStore,
  type ArtifactStore,
  type AssetStore,
  type Database,
  type MeasurementIngestStore,
} from "@agentbadge/database";

import {
  ingestMeasurement,
  type MeasurementIngestDeps,
} from "../../src/server/lib/process/measurement/ingest";
import {
  MEASUREMENT_TEST_RUN,
  signMeasurement,
  unsignedMeasurement,
  type MeasurementFixture,
} from "./measurement-test-utils";

export interface MeasurementStores {
  artifacts: ArtifactStore;
  measurementIngests: MeasurementIngestStore;
  assets: AssetStore;
}

const HAS_PG = Boolean(process.env.DATABASE_URL);
export const tenantFor = (label: string) => `tenant-${label}-${MEASUREMENT_TEST_RUN}`;

export function depsFor(
  stores: MeasurementStores,
  fixture: MeasurementFixture,
  tenant: string,
  overrides: Partial<MeasurementIngestDeps> = {},
): MeasurementIngestDeps {
  return {
    artifacts: stores.artifacts,
    measurementIngests: stores.measurementIngests,
    assets: stores.assets,
    registry: [fixture.registryRecord],
    tenant,
    now: () => new Date("2026-12-02T14:30:01.120Z"),
    ...overrides,
  };
}

export async function acceptFirst(
  stores: MeasurementStores,
  fixture: MeasurementFixture,
  tenant: string,
  deps: MeasurementIngestDeps,
) {
  const signed = await signMeasurement(
    unsignedMeasurement(fixture, 1),
    fixture.account,
  );
  const result = await ingestMeasurement(
    signed,
    { httpWallet: fixture.account.address.toLowerCase() },
    deps,
  );
  expect(result).toMatchObject({ ok: true, duplicate: false, sequenceNumber: 1 });
  if (!result.ok) throw new Error(`expected accept: ${result.rejection.message}`);
  return { signed, result };
}

export function failingFirstInsert(
  store: MeasurementIngestStore,
  code: string,
): MeasurementIngestStore {
  let failed = false;
  return {
    insertMeasurementIngest: async (input, options) => {
      if (!failed) {
        failed = true;
        const err = new Error(`injected ${code}`) as Error & { code: string };
        err.code = code;
        throw err;
      }
      return store.insertMeasurementIngest(input, options);
    },
    getByIngestId: (id) => store.getByIngestId(id),
    findAcceptedByArtifactDigest: (digest) => store.findAcceptedByArtifactDigest(digest),
    getLatestAcceptedSequence: (key) => store.getLatestAcceptedSequence(key),
    listBySequenceKey: (key) => store.listBySequenceKey(key),
    visibleWatermarkSeq: () => store.visibleWatermarkSeq(),
    listRowsUpToWatermark: async () => [],
  };
}

type RegisterMeasurementTests = (stores: MeasurementStores) => void;

function registerServiceParity(
  label: string,
  makeStores: () => MeasurementStores,
  registerTests: RegisterMeasurementTests,
) {
  describe(label, () => {
    const stores = makeStores();
    registerTests(stores);
  });
}

export function registerMeasurementParitySuites(
  label: string,
  registerTests: RegisterMeasurementTests,
) {
  registerServiceParity(`in-memory ${label}`, () => ({
    artifacts: new InMemoryArtifactStore(),
    measurementIngests: new InMemoryMeasurementIngestStore(),
    assets: new InMemoryAssetStore(),
  }), registerTests);

  describe.skipIf(!HAS_PG)(`PostgreSQL ${label}`, () => {
    // Keep the PG handle suite-scoped. A module-global handle is unsafe when
    // several measurement files execute in one Bun process: the first file's
    // afterAll close must not poison still-running parity suites.
    let database: Database | undefined;
    afterAll(async () => {
      await database?.close();
      database = undefined;
    });
    registerServiceParity(`postgres ${label}`, () => {
      database ??= createDatabase({ enabled: true, url: process.env.DATABASE_URL });
      return {
        artifacts: database.artifacts,
        measurementIngests: database.measurementIngests,
        assets: database.assets,
      };
    }, registerTests);
  });
}
