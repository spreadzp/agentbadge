#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/077ff8e4a4dd94b8e8611798b57effdebe3d3e7afb3c22cab110b1d3aa67ae71/contract';
import endContract from '../../snapshots/077ff8e4a4dd94b8e8611798b57effdebe3d3e7afb3c22cab110b1d3aa67ae71/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/1dd9d1e3310831bde09be55c7a11e688b07c4519769bbce9c3c403978cb2ad6f/contract';
import startContract from '../../snapshots/1dd9d1e3310831bde09be55c7a11e688b07c4519769bbce9c3c403978cb2ad6f/contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createIndex({
        schema: 'public',
        table: 'processDemoAssignment',
        index: 'processDemoAssignment_one_active_role_df1bfa6b',
        columns: ['taskId', 'role'],
        extras: { where: "(status = 'ACTIVE')", unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'processDemoExecution',
        index: 'processDemoExecution_one_live_role_27e55f8c',
        columns: ['taskId', 'role'],
        extras: {
          where:
            "(state NOT IN ('ACCEPTED','REJECTED','CANCELLED','AGENT_NOT_STARTED','AGENT_STALLED','SUBMISSION_MISSING','CI_STALLED','REVIEW_INCOMPLETE','VERIFIER_UNAVAILABLE'))",
          unique: true,
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
