#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/2db27bd78eb97e13ca0b830e371049d2d285b4a6777322dc57133d14c59187a0/contract';
import startContract from '../../snapshots/2db27bd78eb97e13ca0b830e371049d2d285b4a6777322dc57133d14c59187a0/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/881975cb94269a5e278fee464166bbbf708f435c792e01a2f6e321b0e2987993/contract';
import endContract from '../../snapshots/881975cb94269a5e278fee464166bbbf708f435c792e01a2f6e321b0e2987993/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'delegation',
        columns: [
          col('action', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('delegate', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('delegateKey', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('delegationId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('delegator', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('delegatorKey', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('domain', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('expiresAt', 'timestamptz', { codecRef: { codecId: 'pg/timestamptz-string@1' } }),
          col('issuedByDelegationId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('mayRedelegate', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('processInstanceId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('revokedAt', 'timestamptz', { codecRef: { codecId: 'pg/timestamptz-string@1' } }),
          col('stepId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['delegationId'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'delegation',
        index: 'delegation_created_9575dbd7',
        columns: ['createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'delegation',
        index: 'delegation_delegate_key_2e468bdf',
        columns: ['delegateKey'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'delegation',
        index: 'delegation_delegator_key_ace9be64',
        columns: ['delegatorKey'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'delegation',
        index: 'delegation_issued_by_69ad445f',
        columns: ['issuedByDelegationId'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
