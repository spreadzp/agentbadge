#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/bd212707e1808318246789684335191cc2b60e606650151a5a4876b49d8089f7/contract';
import startContract from '../../snapshots/bd212707e1808318246789684335191cc2b60e606650151a5a4876b49d8089f7/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/fefd2b641e14de4d77cdf518126d283777a84a801426b39109d92d1cd04b6f1d/contract';
import endContract from '../../snapshots/fefd2b641e14de4d77cdf518126d283777a84a801426b39109d92d1cd04b6f1d/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'processDemoBudgetEvent',
        columns: [
          col('atMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('budgetTokens', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('estimateVersion', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('pctBp', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('usedTokens', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoExecutionUsage',
        columns: [
          col('cachedInputTokens', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('inputTokens', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('model', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('operationId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('outputTokens', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('provider', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('reasoningTokens', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('recordedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('source', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoOverrunClassification',
        columns: [
          col('atMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('budgetTokens', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('classifiedBy', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('notes', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('reason', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('usedTokens', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoSliceEstimate',
        columns: [
          col('complexityEstimate', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('createdAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('createdBy', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('estimatedInputTokens', 'int8', {
            notNull: true,
            codecRef: { codecId: 'pg/int8@1' },
          }),
          col('estimatedOutputTokens', 'int8', {
            notNull: true,
            codecRef: { codecId: 'pg/int8@1' },
          }),
          col('estimationVersion', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('reason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('rewardAmount', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('rewardCurrency', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('role', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('roleRequirement', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('taskId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('version', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoTaskEstimate',
        columns: [
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('createdAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('createdBy', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('currency', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('includedReworkIterations', 'int4', {
            notNull: true,
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('reason', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('roleBudgets', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('taskId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('total', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('version', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoBudgetEvent',
        constraint: 'pdBudgetEvt_exec_ver_kind',
        columns: ['executionId', 'estimateVersion', 'kind'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoExecutionUsage',
        constraint: 'pdUsage_exec_op',
        columns: ['executionId', 'operationId'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSliceEstimate',
        constraint: 'pdSliceEst_exec_version',
        columns: ['executionId', 'version'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoTaskEstimate',
        constraint: 'pdTaskEst_task_version',
        columns: ['taskId', 'version'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoBudgetEvent',
        index: 'pdBudgetEvt_exec_at',
        columns: ['executionId', 'atMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoExecutionUsage',
        index: 'pdUsage_exec_recorded',
        columns: ['executionId', 'recordedAtMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoOverrunClassification',
        index: 'pdOverrun_exec_at',
        columns: ['executionId', 'atMs'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoSliceEstimate',
        index: 'pdSliceEst_task',
        columns: ['taskId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoTaskEstimate',
        index: 'pdTaskEst_task_created',
        columns: ['taskId', 'createdAtMs'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
