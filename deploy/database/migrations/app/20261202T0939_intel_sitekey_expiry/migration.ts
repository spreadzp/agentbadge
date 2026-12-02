#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/2db27bd78eb97e13ca0b830e371049d2d285b4a6777322dc57133d14c59187a0/contract';
import endContract from '../../snapshots/2db27bd78eb97e13ca0b830e371049d2d285b4a6777322dc57133d14c59187a0/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/bc2ea9b0efc5ce587c73ea8bae6a487fd0af8ab14dc32d9800697e6f7c8b558d/contract';
import startContract from '../../snapshots/bc2ea9b0efc5ce587c73ea8bae6a487fd0af8ab14dc32d9800697e6f7c8b558d/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'intelSiteKey',
        column: col('expiresAt', 'timestamptz', {
          codecRef: { codecId: 'pg/timestamptz-string@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'intelSiteKey',
        column: col('lastUsedAt', 'timestamptz', {
          codecRef: { codecId: 'pg/timestamptz-string@1' },
        }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'intelSiteKey',
        index: 'intelSiteKey_expiresAt_idx_6b6b8c10',
        columns: ['expiresAt'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
