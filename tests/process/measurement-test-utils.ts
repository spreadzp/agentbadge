/** Shared deterministic helpers for SLICE-240-1 measurement tests. */
import { createHash, randomUUID } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

import type { AssetStore } from "@agentbadge/database";
import { buildAccessChallenge } from "../../src/server/middleware/agent-auth";
import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";
import type { MeasurementObservationInput } from "../../src/server/lib/process/measurement/types";
import type { DeviceTrustRecord } from "../../src/config/device-trust";

export type TestAccount = ReturnType<typeof privateKeyToAccount>;

// Hardhat well-known keys — test-only, never real funds.
export const measurementDevice = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
export const measurementOther = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

export const MEASUREMENT_TEST_RUN = `r${Date.now()}`;
let measurementSeq = 0;
export const nextMeasurementSeq = (): number => ++measurementSeq;

export type UnsignedMeasurement = Omit<MeasurementObservationInput, "signature">;

export interface MeasurementFixture {
  account: TestAccount;
  deviceRef: MeasurementObservationInput["deviceRef"];
  subjectAssetRef: MeasurementObservationInput["subjectAssetRef"];
  registryRecord: DeviceTrustRecord;
}

export function measurementFixture(
  label: string,
  account: TestAccount = measurementDevice,
): MeasurementFixture {
  const unique = `${label}-${MEASUREMENT_TEST_RUN}-${nextMeasurementSeq()}`
    .replace(/[^a-zA-Z0-9-]/g, "-")
    .slice(0, 96);
  const deviceRef = {
    type: "DEVICE" as const,
    externalReferences: [
      {
        namespace: "eip155:5042002",
        referenceType: "address",
        value: account.address,
      },
      {
        namespace: "agentbadge:measurement-test",
        referenceType: "serial",
        value: `sensor-${unique}`,
      },
    ],
  };
  return {
    account,
    deviceRef,
    subjectAssetRef: {
      assetType: "physical.batch",
      domain: "supply-chain",
      externalReferences: [
        {
          namespace: "agentbadge:measurement-test",
          referenceType: "batch",
          value: `batch-${unique}`,
        },
      ],
    },
    registryRecord: {
      deviceClass: "measurement-test-sensor",
      maxBackwardSkewMs: 60_000,
      deviceRef,
      note: "measurement ingest test fixture",
    },
  };
}

export function unsignedMeasurement(
  fixture: MeasurementFixture,
  sequenceNumber: number,
  overrides: Partial<UnsignedMeasurement> = {},
): UnsignedMeasurement {
  const base: UnsignedMeasurement = {
    schema: "measurement-observation/1",
    subjectAssetRef: fixture.subjectAssetRef,
    deviceRef: fixture.deviceRef,
    property: "temperature",
    value: "-2.500",
    unit: "Cel",
    observedAt: "2026-12-02T14:30:00.000Z",
    sequenceNumber,
    trustLevel: "DECLARED",
  };
  return { ...base, ...overrides };
}

/** Sign the exact EIP-191 payload: JCS(unsigned observation). */
export async function signMeasurement(
  unsigned: UnsignedMeasurement,
  account: TestAccount,
): Promise<MeasurementObservationInput> {
  const signature = await account.signMessage({ message: jcsCanonical(unsigned) });
  return {
    ...unsigned,
    signature: { scheme: "eip191", value: signature },
  };
}

export async function registerMeasurementAsset(
  assets: AssetStore,
  fixture: MeasurementFixture,
  tenant?: string,
): Promise<void> {
  await assets.registerAsset({
    tenant,
    domain: fixture.subjectAssetRef.domain,
    assetType: fixture.subjectAssetRef.assetType,
    externalReferences: fixture.subjectAssetRef.externalReferences,
  });
}

/** v2 transport signature headers for the exact raw body bytes. */
export async function signedTransportHeaders(
  account: TestAccount,
  method: string,
  path: string,
  body = "",
): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomUUID();
  const signature = await account.signMessage({
    message: buildAccessChallenge({
      wallet: account.address,
      method,
      path,
      timestamp,
      nonce,
      bodyHash: body ? createHash("sha256").update(body).digest("hex") : "-",
    }),
  });
  return {
    "x-wallet": account.address,
    "x-sig": signature,
    "x-timestamp": String(timestamp),
    "x-nonce": nonce,
  };
}

export const ZERO_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000";
