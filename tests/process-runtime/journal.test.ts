import { describe, expect, it } from "vitest";
import {
  createDatabase,
  InMemoryJournalStore,
  type ProcessJournalStore,
} from "@agentbadge/database";

/**
 * SLICE-245-2 (EPIC-245, D-245-Q3 + D-143): execution-journal fallback
 * parity — the disabled-DB path must expose the SAME journal contract
 * the dispatcher/sweeper will rely on. The exhaustive shared suite
 * lives in packages/database/tests/process-journal.test.ts (runs on
 * both impls); this file proves the server-side wiring: getDatabase
 * without a URL → non-null InMemoryJournalStore honouring
 * commandId dedup + claim/complete transitions.
 */

function freshStore(): ProcessJournalStore {
  return new InMemoryJournalStore();
}

describe("execution journal — server fallback parity (245-2)", () => {
  it("createDatabase(disabled) exposes a non-null in-memory journal", () => {
    const db = createDatabase({ enabled: false });
    expect(db.processJournal).toBeInstanceOf(InMemoryJournalStore);
  });

  it("commandId UNIQUE: replay resolves to the recorded row, never a dup", async () => {
    const store = freshStore();
    const cmd = {
      commandId: "cmd-srv-1",
      processInstanceId: "proc-1",
      stepId: "s1",
      kind: "CompleteStep",
      payload: { a: 1 },
    };
    const first = await store.insert(cmd);
    const replay = await store.insert({ ...cmd, payload: { a: 2 } });
    expect(first.duplicate).toBe(false);
    expect(replay.duplicate).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(replay.entry.payload).toEqual({ a: 1 });
    const got = await store.getByCommandId("cmd-srv-1");
    expect(got?.status).toBe("PENDING");
  });

  it("PENDING→RUNNING→DONE: claim holds a fenced lease, foreign claim refused", async () => {
    const store = freshStore();
    await store.insert({
      commandId: "cmd-srv-2",
      processInstanceId: "proc-1",
      stepId: "s1",
      kind: "WakeStep",
      payload: {},
      scheduledAtMs: Date.now() - 1,
    });
    const due = await store.listPending(Date.now());
    expect(due.map((e) => e.commandId)).toContain("cmd-srv-2");

    const lease = { owner: "dispatch-1", untilMs: Date.now() + 60_000 };
    const claimed = await store.claim("cmd-srv-2", lease);
    expect(claimed?.status).toBe("RUNNING");
    expect(await store.listPending(Date.now())).toHaveLength(0);

    const foreign = await store.claim("cmd-srv-2", {
      owner: "dispatch-2",
      untilMs: Date.now() + 60_000,
    });
    expect(foreign).toBeNull();
    // exact replay → idempotent (untilMs = fencing token)
    expect((await store.claim("cmd-srv-2", lease))?.id).toBe(claimed?.id);

    const done = await store.complete("cmd-srv-2", {
      status: "DONE",
      result: { settled: true },
    }, lease);
    expect(done?.status).toBe("DONE");
    expect(done?.leaseOwner).toBeNull();
    // terminal: neither claim nor complete moves it again
    expect(await store.claim("cmd-srv-2", lease)).toBeNull();
    expect(
      await store.complete("cmd-srv-2", { status: "FAILED" }, lease),
    ).toBeNull();
  });

  it("sweeper surface: expired lease → reschedule retry bumps attempt", async () => {
    const store = freshStore();
    await store.insert({
      commandId: "cmd-srv-3",
      processInstanceId: "proc-1",
      stepId: "s1",
      kind: "TimeoutStep",
      payload: {},
    });
    const expired = Date.now() - 1;
    await store.claim("cmd-srv-3", { owner: "dead-worker", untilMs: expired });
    const stale = await store.listExpiredLeases(Date.now());
    expect(stale.map((e) => e.commandId)).toEqual(["cmd-srv-3"]);

    const retried = await store.reschedule("cmd-srv-3", {
      scheduledAtMs: Date.now() + 5_000,
      lastError: "lease expired",
      incrementAttempt: true,
    }, { owner: "dead-worker", untilMs: expired }); // observed fence
    expect(retried?.status).toBe("PENDING");
    expect(retried?.attempt).toBe(2);
    expect(retried?.leaseOwner).toBeNull();
    // deferred wake — not due yet
    expect(await store.listPending(Date.now())).toHaveLength(0);
  });
});
