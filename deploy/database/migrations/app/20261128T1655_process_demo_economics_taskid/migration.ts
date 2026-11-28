#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/1dd9d1e3310831bde09be55c7a11e688b07c4519769bbce9c3c403978cb2ad6f/contract';
import endContract from '../../snapshots/1dd9d1e3310831bde09be55c7a11e688b07c4519769bbce9c3c403978cb2ad6f/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/fefd2b641e14de4d77cdf518126d283777a84a801426b39109d92d1cd04b6f1d/contract';
import startContract from '../../snapshots/fefd2b641e14de4d77cdf518126d283777a84a801426b39109d92d1cd04b6f1d/contract.json' with { type: 'json' };
import postgres from '@prisma/orm-postgres/runtime';
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

const { sql: db, contract } = postgres<End>({ contractJson: endContract });

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'processDemoBudgetEvent',
        column: col('taskId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.dataTransform(contract, 'backfill-processDemoBudgetEvent-taskId', {
        check: () =>
          db.public.processDemoBudgetEvent
            .select('id')
            .where((f, fns) => fns.eq(f.taskId, null))
            .limit(1),
        run: () =>
          db.public.processDemoBudgetEvent
            .update({ taskId: '', updatedAt: '2026-11-28T16:54:52.179Z' })
            .where((f, fns) => fns.eq(f.taskId, null)),
      }),
      this.setNotNull({ schema: 'public', table: 'processDemoBudgetEvent', column: 'taskId' }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoBudgetEvent',
        index: 'pdBudgetEvt_task_at',
        columns: ['taskId', 'atMs'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
