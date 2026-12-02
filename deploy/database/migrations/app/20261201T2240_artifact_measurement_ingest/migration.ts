#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/bc2ea9b0efc5ce587c73ea8bae6a487fd0af8ab14dc32d9800697e6f7c8b558d/contract';
import endContract from '../../snapshots/bc2ea9b0efc5ce587c73ea8bae6a487fd0af8ab14dc32d9800697e6f7c8b558d/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/e1a960a31620d646d53839acb6a31efbfaf571268f5510d5799c63a14273fccc/contract';
import startContract from '../../snapshots/e1a960a31620d646d53839acb6a31efbfaf571268f5510d5799c63a14273fccc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'artifact',
        columns: [
          col('bytes', 'bytea', { codecRef: { codecId: 'pg/bytea@1' } }),
          col('canonicalJson', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('digest', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['digest'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'measurementIngest',
        columns: [
          col('artifactDigest', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('assessedTrustLevel', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('canonicalDeviceRef', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('declaredTrustLevel', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('ingestId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('observedAt', 'timestamptz', { codecRef: { codecId: 'pg/timestamptz-string@1' } }),
          col('payload', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('property', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('receivedAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('rejectCode', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('rejectReason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('sequenceNumber', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tenant', 'text', {
            notNull: true,
            default: lit('default'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['ingestId'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'artifact',
        index: 'artifact_kind_created_a3b548ae',
        columns: ['kind', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_accepted_artifact_digest_1a7ec67a',
        columns: ['artifactDigest'],
        extras: { where: '("status" = \'ACCEPTED\')', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_accepted_sequence_f81b585e',
        columns: ['tenant', 'canonicalDeviceRef', 'property', 'sequenceNumber'],
        extras: { where: '("status" = \'ACCEPTED\')', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_artifact_digest_ec78a173',
        columns: ['artifactDigest'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_sequence_received_070423ad',
        columns: ['tenant', 'canonicalDeviceRef', 'property', 'receivedAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_status_received_bfe57732',
        columns: ['status', 'receivedAt'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
