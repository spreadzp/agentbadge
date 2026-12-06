#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/881975cb94269a5e278fee464166bbbf708f435c792e01a2f6e321b0e2987993/contract';
import startContract from '../../snapshots/881975cb94269a5e278fee464166bbbf708f435c792e01a2f6e321b0e2987993/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/f6884cd5761499d2a5d9dcdc347fe03b8eef42e623246a1b919bab6c2997dff4/contract';
import endContract from '../../snapshots/f6884cd5761499d2a5d9dcdc347fe03b8eef42e623246a1b919bab6c2997dff4/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit, rawSql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'measurementIngest',
        column: col('bindingVerdict', 'text', {
          notNull: true,
          default: lit('NOT_EVALUATED'),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'measurementIngest',
        column: col('signatureVerdict', 'text', {
          notNull: true,
          default: lit('NOT_EVALUATED'),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'measurementIngest',
        column: col('temporalVerdict', 'text', {
          notNull: true,
          default: lit('NOT_EVALUATED'),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'measurementIngest',
        column: col('ingestSeq', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
      }),
      rawSql({
        id: 'data_migration.backfill-measurementIngest-ingestSeq',
        label: 'Data transform: backfill-measurementIngest-ingestSeq',
        operationClass: 'data',
        target: { id: 'postgres' },
        precheck: [
          {
            description: 'Check backfill-measurementIngest-ingestSeq has work to do',
            sql: 'SELECT EXISTS (SELECT "ingestId" FROM "public"."measurementIngest" WHERE "ingestSeq" IS NULL LIMIT 1) AS ok',
            params: [],
          },
        ],
        execute: [
          {
            description: 'Run backfill-measurementIngest-ingestSeq',
            sql: 'UPDATE "public"."measurementIngest" AS mi SET "ingestSeq" = ordered."ingestSeq" FROM (SELECT "ingestId", row_number() OVER (ORDER BY "createdAt", "ingestId") AS "ingestSeq" FROM "public"."measurementIngest") AS ordered WHERE mi."ingestId" = ordered."ingestId" AND mi."ingestSeq" IS NULL',
            params: [],
          },
        ],
        postcheck: [
          {
            description: 'Verify backfill-measurementIngest-ingestSeq resolved all violations',
            sql: 'SELECT NOT EXISTS (SELECT "ingestId" FROM "public"."measurementIngest" WHERE "ingestSeq" IS NULL LIMIT 1) AS ok',
            params: [],
          },
        ],
      }),
      this.setNotNull({ schema: 'public', table: 'measurementIngest', column: 'ingestSeq' }),
      this.createIndex({
        schema: 'public',
        table: 'measurementIngest',
        index: 'mi_ingest_seq_3462847f',
        columns: ['ingestSeq'],
        extras: { unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
