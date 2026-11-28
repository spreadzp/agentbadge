#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/2f45337aeabe5c17ec93ad6cc2dbcaca4bf67277d162698e6820d228b8e26145/contract';
import endContract from '../../snapshots/2f45337aeabe5c17ec93ad6cc2dbcaca4bf67277d162698e6820d228b8e26145/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/eb2601abc4ec4f17e449e0e0966202e8f87022c5a3130ff257a00cffcc5c7725/contract';
import startContract from '../../snapshots/eb2601abc4ec4f17e449e0e0966202e8f87022c5a3130ff257a00cffcc5c7725/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'processDemoSession',
        columns: [
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('endedAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('iteration', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('provider', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('sessionRef', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('spec', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('startedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'processDemoExecution',
        column: col('stateEnteredAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSession',
        constraint: 'processDemoSession_executionId_iteration_key',
        columns: ['executionId', 'iteration'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSession',
        constraint: 'processDemoSession_provider_sessionRef_key',
        columns: ['provider', 'sessionRef'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoSession',
        index: 'processDemoSession_executionId_status_idx_e8f5b362',
        columns: ['executionId', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoSession',
        index: 'processDemoSession_status_startedAtMs_idx_d2717133',
        columns: ['status', 'startedAtMs'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
