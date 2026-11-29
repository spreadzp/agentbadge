#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/eb2601abc4ec4f17e449e0e0966202e8f87022c5a3130ff257a00cffcc5c7725/contract';
import endContract from '../../snapshots/eb2601abc4ec4f17e449e0e0966202e8f87022c5a3130ff257a00cffcc5c7725/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/eec9c2ce07470875b45614074c3c244a64d271ad91d8eb9fd45ccc2864b0d0b4/contract';
import startContract from '../../snapshots/eec9c2ce07470875b45614074c3c244a64d271ad91d8eb9fd45ccc2864b0d0b4/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, primaryKey } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'processDemoEvidence',
        columns: [
          col('actorLogin', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('actorMatch', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
          col('agentId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('commitSha', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('dedupeKey', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('deliveryId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('executionId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('kind', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('occurredAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('payloadHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('prNumber', 'int4', { codecRef: { codecId: 'pg/int4@1' } }),
          col('receivedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('repositoryId', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('snapshotId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('taskId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('url', 'text', { codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoRepository',
        columns: [
          col('addedBy', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('defaultBranch', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('fullName', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('owner', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('repositoryId', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('status', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'processDemoSubmissionSnapshot',
        columns: [
          col('baseSha', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('executionId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('headSha', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('iteration', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('prNumber', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('recordedBy', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('repositoryId', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('submittedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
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
        table: 'processDemoWebhookDelivery',
        columns: [
          col('action', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamptz', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
          col('deliveryId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('error', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('event', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('outcome', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('payload', 'json', { notNull: true, codecRef: { codecId: 'pg/json@1' } }),
          col('payloadHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('processedAtMs', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('receivedAtMs', 'int8', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
          col('repositoryId', 'int8', { codecRef: { codecId: 'pg/int8@1' } }),
          col('signatureOk', 'bool', { notNull: true, codecRef: { codecId: 'pg/bool@1' } }),
          col('updatedAt', 'timestamptz', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamptz-string@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoEvidence',
        constraint: 'processDemoEvidence_dedupeKey_key',
        columns: ['dedupeKey'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoRepository',
        constraint: 'processDemoRepository_repositoryId_key',
        columns: ['repositoryId'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSubmissionSnapshot',
        constraint: 'processDemoSubmissionSnapshot_executionId_iteration_key',
        columns: ['executionId', 'iteration'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoSubmissionSnapshot',
        constraint: 'processDemoSubmissionSnapshot_executionId_headSha_key',
        columns: ['executionId', 'headSha'],
      }),
      this.addUnique({
        schema: 'public',
        table: 'processDemoWebhookDelivery',
        constraint: 'processDemoWebhookDelivery_deliveryId_key',
        columns: ['deliveryId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEvidence',
        index: 'processDemoEvidence_executionId_kind_idx_b16b4338',
        columns: ['executionId', 'kind'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEvidence',
        index: 'processDemoEvidence_kind_repositoryId_createdAt_idx_329bd3e2',
        columns: ['kind', 'repositoryId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEvidence',
        index: 'processDemoEvidence_repositoryId_prNumber_kind_idx_f81d778b',
        columns: ['repositoryId', 'prNumber', 'kind'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoEvidence',
        index: 'processDemoEvidence_taskId_kind_idx_01ccd7ec',
        columns: ['taskId', 'kind'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoRepository',
        index: 'processDemoRepository_fullName_idx_08c13ff8',
        columns: ['fullName'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoRepository',
        index: 'processDemoRepository_status_idx_e98638ab',
        columns: ['status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoSubmissionSnapshot',
        index: 'processDemoSubmissionSnapshot_taskId_createdAt_idx_f41547ff',
        columns: ['taskId', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoWebhookDelivery',
        index: 'processDemoWebhookDelivery_event_createdAt_idx_3fbd860a',
        columns: ['event', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoWebhookDelivery',
        index: 'processDemoWebhookDelivery_repositoryId_idx_dce7a8ba',
        columns: ['repositoryId'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
