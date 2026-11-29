#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/473fb28a7e6b7e0d65527399c8cd2dfa8f922c7597651f75397284f4c183c550/contract';
import endContract from '../../snapshots/473fb28a7e6b7e0d65527399c8cd2dfa8f922c7597651f75397284f4c183c550/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/4e51db02cb915da6cb59887b9795b94b03ae9f79bde7d81108781b52365e4fc4/contract';
import startContract from '../../snapshots/4e51db02cb915da6cb59887b9795b94b03ae9f79bde7d81108781b52365e4fc4/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'executionJournalEntry',
        columns: [
          col('attempt', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('commandId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('lastError', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('leaseOwner', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('leaseUntilMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('processInstanceId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('result', 'json', { codecRef: { codecId: 'pg/json@1' } }),
          col('scheduledAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('stepId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'executionJournalEntry',
        constraint: 'executionJournalEntry_commandId_key',
        columns: ['commandId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'executionJournalEntry',
        index: 'ejr_instance_created',
        columns: ['processInstanceId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'executionJournalEntry',
        index: 'ejr_status_lease',
        columns: ['status', 'leaseUntilMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'executionJournalEntry',
        index: 'ejr_status_scheduled',
        columns: ['status', 'scheduledAtMs'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
