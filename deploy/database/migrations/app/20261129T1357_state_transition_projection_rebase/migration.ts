#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/077ff8e4a4dd94b8e8611798b57effdebe3d3e7afb3c22cab110b1d3aa67ae71/contract';
import startContract from '../../snapshots/077ff8e4a4dd94b8e8611798b57effdebe3d3e7afb3c22cab110b1d3aa67ae71/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/4e51db02cb915da6cb59887b9795b94b03ae9f79bde7d81108781b52365e4fc4/contract';
import endContract from '../../snapshots/4e51db02cb915da6cb59887b9795b94b03ae9f79bde7d81108781b52365e4fc4/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'stateTransitionProjection',
        columns: [
          col('anchorStatus', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('commitmentHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('commitmentId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('evidenceRoot', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('fromState', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('policyHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('sourceEventRefs', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('subjectAssetRef', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('subjectNamespace', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('subjectRefType', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('subjectValue', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('toState', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('txHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('verificationResult', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['commitmentId'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'stateTransitionProjection',
        index: 'stp_created_9575dbd7',
        columns: ['createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'stateTransitionProjection',
        index: 'stp_subject_created_6243bf9a',
        columns: ['subjectNamespace', 'subjectRefType', 'subjectValue', 'createdAt'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
