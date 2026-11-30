#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/1c32c410f4f93ed870a23fce3cfa5ebb266fc93687ad6919f98a08eae49db231/contract';
import endContract from '../../snapshots/1c32c410f4f93ed870a23fce3cfa5ebb266fc93687ad6919f98a08eae49db231/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/473fb28a7e6b7e0d65527399c8cd2dfa8f922c7597651f75397284f4c183c550/contract';
import startContract from '../../snapshots/473fb28a7e6b7e0d65527399c8cd2dfa8f922c7597651f75397284f4c183c550/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'receiptPullSig',
        columns: [
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('expiresAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('sigHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['sigHash'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'refundRecord',
        columns: [
          col('amountAtomic', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('asset', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('network', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('nonce', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('payer', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('paymentTx', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('reason', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('refundTx', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('state', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'verifiedPayment',
        columns: [
          col('amountAtomic', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('asset', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('expiresAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('flipLoggedAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('network', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('nonce', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payer', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('paymentTx', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('requirements', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('resource', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('state', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('verifiedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'usageRecord',
        column: col('nonce', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addUnique({
        schema: 'public',
        table: 'refundRecord',
        constraint: 'refundRecord_network_payer_nonce_key',
        columns: ['network', 'payer', 'nonce'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'verifiedPayment',
        constraint: 'verifiedPayment_network_payer_nonce_key',
        columns: ['network', 'payer', 'nonce'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'receiptPullSig',
        index: 'receiptPullSig_expiresAtMs_idx_89d46aa4',
        columns: ['expiresAtMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'refundRecord',
        index: 'refundRecord_state_createdAt_idx_f9712fdb',
        columns: ['state', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'usageRecord',
        index: 'usageRecord_payment_nonce_once_e93e195e',
        columns: ['network', 'payerAddress', 'nonce'],
        extras: { where: '("nonce" IS NOT NULL)', unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'verifiedPayment',
        index: 'verifiedPayment_state_expiresAtMs_idx_851d3f10',
        columns: ['state', 'expiresAtMs'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
