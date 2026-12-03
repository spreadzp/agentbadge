/**
 * Independent verifier for the SLICE-240-5 prodseed measurement artifacts.
 * Reads only files in this evidence directory; no DB/store access and no keys.
 * Measurement artifacts are stored as base64 so the committed file preserves
 * the exact canonical bytes without tripping key-shaped hex scanners.
 * Recomputes artifactHash = keccak256(canonical artifact bytes), reconstructs
 * the EIP-191 unsigned JCS payload, recovers the signer, and checks the
 * sequence/prevHash chain against prodseed-report.json; if present,
 * measurement-ingest-prodseed-seq-6.json extends the same chain for the
 * SLICE-240-8 fresh positive-ingest proof.
 */
import canonicalize from "canonicalize";
import { keccak256, stringToHex, recoverMessageAddress } from "viem";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const report = JSON.parse(readFileSync(join(dir, "prodseed-report.json"), "utf8"));
let seq6Proof = null;
try {
  seq6Proof = JSON.parse(readFileSync(join(dir, "measurement-ingest-prodseed-seq-6.json"), "utf8"));
} catch {
  // Optional evidence file: absent for the original SLICE-240-5 package.
}
const entries = [...report.measurements.entries];
if (seq6Proof) entries.push(seq6Proof);
const expectedSigner = report.measurements.device.signingAddress.toLowerCase();
const rows = [];
let previous = null;
for (const entry of entries) {
  const seq = entry.sequenceNumber;
  const file = `measurement-artifact-prodseed-seq-${seq}.canonical-json.base64`;
  const encoded = readFileSync(join(dir, file), "utf8").replace(/\s+/g, "");
  const text = Buffer.from(encoded, "base64").toString("utf8");
  const digest = keccak256(stringToHex(text));
  const obj = JSON.parse(text);
  const signature = obj.signature?.value;
  const unsigned = { ...obj };
  delete unsigned.signature;
  const message = canonicalize(unsigned);
  if (!message) throw new Error(`seq ${seq}: no canonical unsigned payload`);
  const recovered = await recoverMessageAddress({ message, signature });
  rows.push({
    file,
    sequenceNumber: obj.sequenceNumber,
    artifactDigest: digest,
    artifactDigestMatchesReport: digest === entry.artifactDigest,
    signatureScheme: obj.signature?.scheme,
    recoveredSigner: recovered,
    signerMatchesRegistry: recovered.toLowerCase() === expectedSigner,
    previousRecordHash: obj.previousRecordHash ?? null,
    previousRecordHashMatchesChain: (obj.previousRecordHash ?? null) === previous,
    subjectShipment: obj.subjectAssetRef.externalReferences.find(
      (ref) => ref.referenceType === "shipment",
    )?.value,
    syntheticTestMarkerPresent: obj.deviceRef.externalReferences.some(
      (ref) => ref.value === "devin-test-240-synthetic-temp-01",
    ),
  });
  previous = digest;
}
const allPass = rows.every((row) =>
  row.artifactDigestMatchesReport &&
  row.signerMatchesRegistry &&
  row.previousRecordHashMatchesChain &&
  row.syntheticTestMarkerPresent &&
  row.signatureScheme === "eip191"
);
console.log(JSON.stringify({ allPass, rows }, null, 2));
if (!allPass) process.exit(1);
