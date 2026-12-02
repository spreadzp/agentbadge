/**
 * SLICE-240-1: device lookup over the version-controlled device-trust
 * config. Strict identity: the input deviceRef's reference SET must equal
 * the registered one (order-independent) AND yield the same signing
 * address. An address-hit with a different reference set is NOT the
 * registered device — fail closed as unregistered.
 */
import {
  deriveDeviceSigningAddress,
  deviceRefKey,
  type DeviceTrustRecord,
} from "../../../../config/device-trust";

export interface DeviceLookupHit {
  record: DeviceTrustRecord;
  /** Lowercase 0x EVM signing address derived per D-240-Q15. */
  signingAddress: string;
}

export function lookupDevice(
  registry: readonly DeviceTrustRecord[],
  deviceRef: {
    externalReferences: readonly {
      namespace: string;
      referenceType: string;
      value: string;
    }[];
  },
): DeviceLookupHit | null {
  const address = deriveDeviceSigningAddress(deviceRef);
  if (!address) return null;
  const key = deviceRefKey(deviceRef);
  for (const record of registry) {
    const recordAddress = deriveDeviceSigningAddress(record.deviceRef);
    if (!recordAddress || recordAddress !== address) continue;
    if (deviceRefKey(record.deviceRef) !== key) continue;
    return { record, signingAddress: recordAddress };
  }
  return null;
}
