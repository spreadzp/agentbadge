#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/1963d7280e0e0dd65c651360bf04a192065f974b12d7465b7f2cba89d92f24a9/contract';
import endContract from '../../snapshots/1963d7280e0e0dd65c651360bf04a192065f974b12d7465b7f2cba89d92f24a9/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/f139637ee60fcd03ae89785d293b94f1113a284b4f6cbf2eef20320f5010bf0a/contract';
import startContract from '../../snapshots/f139637ee60fcd03ae89785d293b94f1113a284b4f6cbf2eef20320f5010bf0a/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'evidenceAssembly',
        columns: [
          col('assemblyId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('candidateDigest', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('evaluationAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('gateInput', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('gateInputDigest', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('hopIndex', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('manifest', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('manifestDigest', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('partition', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('shipmentId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['assemblyId'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'evidenceAssembly',
        index: 'ea_hop_evaluation_ee1ae48d',
        columns: ['shipmentId', 'hopIndex', 'evaluationAt'],
        extras: { unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
