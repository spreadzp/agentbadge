#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/2f45337aeabe5c17ec93ad6cc2dbcaca4bf67277d162698e6820d228b8e26145/contract';
import startContract from '../../snapshots/2f45337aeabe5c17ec93ad6cc2dbcaca4bf67277d162698e6820d228b8e26145/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/bd212707e1808318246789684335191cc2b60e606650151a5a4876b49d8089f7/contract';
import endContract from '../../snapshots/bd212707e1808318246789684335191cc2b60e606650151a5a4876b49d8089f7/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, lit, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'processDemoAcceptanceVerdict',
        columns: [
          col('ciEvidenceId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('ciVerdict', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('decidedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('decidedBy', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('decision', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('iteration', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('reasonCodes', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('reviewerEvidenceId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('reviewerVerdict', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('signature', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('signer', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('snapshotId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('taskId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('verifierAgentId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('verifierAssignmentId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('verifierOutcome', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoEscrowObligation',
        columns: [
          col('amount', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('condition', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('conditionMetAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('correlationId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('currency', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('depositTxHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('escrowState', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('jobRef', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('recipientWallet', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('reclaimTxHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('releaseTxHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('role', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('settleInitiated', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('settledAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('taskId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoSettlementReceipt',
        columns: [
          col('blockNumber', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('chainId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('checkedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('confirmations', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('obligationId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('purpose', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('receiptStatus', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('txHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoEscrowObligation',
        constraint: 'processDemoEscrowObligation_taskId_role_key',
        columns: ['taskId', 'role'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSettlementReceipt',
        constraint: 'processDemoSettlementReceipt_txHash_key',
        columns: ['txHash'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoAcceptanceVerdict',
        index: 'pdVerdict_exec_decided',
        columns: ['executionId', 'decidedAtMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoAcceptanceVerdict',
        index: 'pdVerdict_snapshot',
        columns: ['snapshotId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoAcceptanceVerdict',
        index: 'pdVerdict_task_decided',
        columns: ['taskId', 'decidedAtMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEscrowObligation',
        index: 'processDemoEscrowObligation_correlationId_idx_d20f6416',
        columns: ['correlationId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEscrowObligation',
        index: 'processDemoEscrowObligation_executionId_idx_91c14e03',
        columns: ['executionId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEscrowObligation',
        index: 'processDemoEscrowObligation_status_idx_e98638ab',
        columns: ['status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoSettlementReceipt',
        index: 'processDemoSettlementReceipt_obligationId_purpose_idx_6ccaf19e',
        columns: ['obligationId', 'purpose'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
