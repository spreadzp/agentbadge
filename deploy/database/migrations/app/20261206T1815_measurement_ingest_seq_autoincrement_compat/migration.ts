#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/1963d7280e0e0dd65c651360bf04a192065f974b12d7465b7f2cba89d92f24a9/contract';
import startContract from '../../snapshots/1963d7280e0e0dd65c651360bf04a192065f974b12d7465b7f2cba89d92f24a9/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/2d1077252e9d9018c857543ddfc10acae90074322c7107427401ed06c772e4c1/contract';
import endContract from '../../snapshots/2d1077252e9d9018c857543ddfc10acae90074322c7107427401ed06c772e4c1/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, rawSql } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    // Contract gained `@default(autoincrement())` on MeasurementIngest.ingestSeq
    // (BIGSERIAL semantics) so pre-hardening runtimes (<= 0.7.8) that insert
    // without ingestSeq keep working during the release window and on any
    // rollback. The planner produces no operations for this retrofit, so the
    // serial-equivalent DDL is authored here directly: same end state as a
    // planner-created BIGSERIAL column (int8 + sequence-owned nextval default).
    // Hardened writers assign ingestSeq explicitly inside their serialized
    // transaction; an explicit value overrides the default, exactly as on any
    // BIGSERIAL column.
    return [
      rawSql({
        id: 'compat.measurementIngest-ingestSeq-bigserial',
        label: 'Retrofit BIGSERIAL semantics on measurementIngest.ingestSeq',
        operationClass: 'additive',
        target: { id: 'postgres' },
        precheck: [
          {
            description: 'ingestSeq has no sequence-backed default yet',
            sql: `SELECT NOT EXISTS (
  SELECT 1
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = '"measurementIngest"'::regclass
    AND a.attname = 'ingestSeq'
    AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'
) AS ok`,
            params: [],
          },
        ],
        execute: [
          {
            description: 'Create the serial sequence',
            sql: 'CREATE SEQUENCE IF NOT EXISTS "measurementIngest_ingestSeq_seq"',
            params: [],
          },
          {
            description: 'Anchor the sequence above the current maximum',
            sql: `SELECT setval(
  '"measurementIngest_ingestSeq_seq"',
  GREATEST(COALESCE((SELECT max("ingestSeq") FROM "measurementIngest"), 0), 0) + 1,
  false
)`,
            params: [],
          },
          {
            description: 'Attach the serial-style default',
            sql: `ALTER TABLE "measurementIngest"
  ALTER COLUMN "ingestSeq" SET DEFAULT nextval('"measurementIngest_ingestSeq_seq"'::regclass)`,
            params: [],
          },
          {
            description: 'Bind sequence ownership to the column (BIGSERIAL semantics)',
            sql: `ALTER SEQUENCE "measurementIngest_ingestSeq_seq"
  OWNED BY "measurementIngest"."ingestSeq"`,
            params: [],
          },
        ],
        postcheck: [
          {
            description: 'ingestSeq carries a nextval default',
            sql: `SELECT EXISTS (
  SELECT 1
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = '"measurementIngest"'::regclass
    AND a.attname = 'ingestSeq'
    AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'
) AS ok`,
            params: [],
          },
        ],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
