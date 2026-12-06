#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/f139637ee60fcd03ae89785d293b94f1113a284b4f6cbf2eef20320f5010bf0a/contract';
import endContract from '../../snapshots/f139637ee60fcd03ae89785d293b94f1113a284b4f6cbf2eef20320f5010bf0a/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/f6884cd5761499d2a5d9dcdc347fe03b8eef42e623246a1b919bab6c2997dff4/contract';
import startContract from '../../snapshots/f6884cd5761499d2a5d9dcdc347fe03b8eef42e623246a1b919bab6c2997dff4/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'deviceBinding',
        columns: [
          col('bindingId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('canonicalDeviceRef', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('prevRecordHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('reason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('recordedAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('registeredBy', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('registryVersion', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('scopeKind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('scopeRef', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('supersedesBindingId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('validFrom', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('validTo', 'timestamptz', { codecRef: { codecId: 'pg/timestamptz-string@1' } }),
        ],
        constraints: [primaryKey(['bindingId'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'deviceBinding',
        index: 'db_device_version_184ab87c',
        columns: ['canonicalDeviceRef', 'registryVersion'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'deviceBinding',
        index: 'db_registry_version_a2abf53a',
        columns: ['registryVersion'],
        extras: { unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
