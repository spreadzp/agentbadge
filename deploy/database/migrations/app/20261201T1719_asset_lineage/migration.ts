#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/1c32c410f4f93ed870a23fce3cfa5ebb266fc93687ad6919f98a08eae49db231/contract';
import startContract from '../../snapshots/1c32c410f4f93ed870a23fce3cfa5ebb266fc93687ad6919f98a08eae49db231/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/e1a960a31620d646d53839acb6a31efbfaf571268f5510d5799c63a14273fccc/contract';
import endContract from '../../snapshots/e1a960a31620d646d53839acb6a31efbfaf571268f5510d5799c63a14273fccc/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'asset',
        columns: [
          col('assetType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('createdByActorRef', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('domain', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tenant', 'text', {
            notNull: true,
            default: lit('default'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'assetExternalReference',
        columns: [
          col('assetId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('namespace', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('referenceType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tenant', 'text', {
            notNull: true,
            default: lit('default'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('value', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'assetRelationship',
        columns: [
          col('childAssetId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('operationEventRef', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('parentAssetId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('quantity', 'numeric', { codecRef: { codecId: 'pg/numeric@1' } }),
          col('relationType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('unit', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'assetExternalReference',
        constraint: 'assetExternalReference_tenant_namespace_referenceType_value_key',
        columns: ['tenant', 'namespace', 'referenceType', 'value'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'assetExternalReference',
        index: 'assetExternalReference_assetId_idx_4ebe630a',
        columns: ['assetId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'assetRelationship',
        index: 'assetRelationship_childAssetId_idx_3b72cc3a',
        columns: ['childAssetId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'assetRelationship',
        index: 'assetRelationship_parentAssetId_idx_935b517c',
        columns: ['parentAssetId'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
