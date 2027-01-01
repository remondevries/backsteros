import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OPEN_RUNNING_TIMER_WITHOUT_ENTRY_GRACE_MS } from "@backsteros/contracts";

import { timeEntries } from "../../db/schema.js";
import type { DbExecutor } from "./types.js";

import {
  resolveOpenEntrySessionSeconds,
  sessionShareFromEntityTotal,
  stopOpenTimeEntry,
  stoppedTimerDurationSeconds,
  stopTimeEntryById,
  updateTimeEntry,
} from "./time-entries.js";

describe("sessionShareFromEntityTotal", () => {
  it("isolates open-session seconds from closed sum", () => {
    assert.equal(sessionShareFromEntityTotal(100, 150), 50);
  });

  it("clamps when entity total is below closed sum", () => {
    assert.equal(sessionShareFromEntityTotal(100, 80), 0);
  });

  it("matches PF-52-style cache = closed + open session", () => {
    assert.equal(sessionShareFromEntityTotal(3165, 8199), 5034);
  });
});

describe("resolveOpenEntrySessionSeconds", () => {
  const startedAt = new Date("2026-11-24T10:41:54.368Z");

  it("freezes at checkpoint for a multi-day stale open entry", () => {
    const updatedAt = new Date("2026-11-24T12:06:14.258Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.ok(
      now.getTime() - updatedAt.getTime() > OPEN_RUNNING_TIMER_WITHOUT_ENTRY_GRACE_MS,
    );
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt,
        updatedAt,
        durationSeconds: 5034,
        now,
      }),
      5034,
    );
  });

  it("adds elapsed since last checkpoint while actively checkpointed", () => {
    const updatedAt = new Date("2026-11-30T17:59:30.000Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt,
        updatedAt,
        durationSeconds: 100,
        now,
      }),
      130,
    );
  });

  it("treats a never-checkpointed fresh start as wall from start", () => {
    const started = new Date("2026-11-30T17:59:00.000Z");
    const now = new Date("2026-11-30T18:00:00.000Z");
    assert.equal(
      resolveOpenEntrySessionSeconds({
        startedAt: started,
        updatedAt: started,
        durationSeconds: 0,
        now,
      }),
      60,
    );
  });
});

describe("stopping a timer records elapsed wall time (OS-234)", () => {
  const startedAt = new Date("2027-01-01T09:12:55.491Z");
  const endedAt = new Date("2027-01-01T09:20:10.263Z");

  function fixture(overrides: Record<string, unknown> = {}) {
    let row: Record<string, unknown> = {
      id: "entry",
      workspaceId: "ws",
      entityType: "task",
      entityId: "task",
      actorUserId: null,
      actorContactId: null,
      startedAt,
      updatedAt: startedAt,
      endedAt: null,
      durationSeconds: 0,
      source: "timer",
      deletedAt: null,
      labelIds: [],
      ...overrides,
    };
    const entryUpdates: Record<string, unknown>[] = [];
    const chain = (value: () => unknown): any => {
      const q: any = {};
      for (const name of ["from", "where", "limit", "orderBy", "returning"]) {
        q[name] = () => q;
      }
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve().then(value).then(resolve, reject);
      return q;
    };
    const executor = {
      select(fields?: unknown) {
        return chain(() => (fields ? [{ total: row.durationSeconds }] : [{ ...row }]));
      },
      update(table: unknown) {
        return {
          set(patch: Record<string, unknown>) {
            return chain(() => {
              if (table === timeEntries) {
                entryUpdates.push(patch);
                row = { ...row, ...patch };
              }
              return [{ ...row }];
            });
          },
        };
      },
    } as unknown as DbExecutor;
    return { executor, get: () => row, entryUpdates };
  }

  it("rounds elapsed time and clamps an end before the start", () => {
    assert.equal(stoppedTimerDurationSeconds(startedAt, endedAt), 435);
    assert.equal(stoppedTimerDurationSeconds(new Date(0), new Date(1499)), 1);
    assert.equal(stoppedTimerDurationSeconds(new Date(0), new Date(1500)), 2);
    assert.equal(stoppedTimerDurationSeconds(endedAt, startedAt), 0);
  });

  it("records 435 seconds for an agent timer without checkpoints and fills the actor", async () => {
    const f = fixture();
    const stopped = await stopOpenTimeEntry(
      "ws",
      {
        entityType: "task",
        entityId: "task",
        endedAt,
        now: endedAt,
        actor: { contactId: "agent" },
      },
      f.executor,
    );
    assert.equal(stopped?.durationSeconds, 435);
    assert.equal(f.get().actorContactId, "agent");
    assert.equal(f.get().actorUserId, null);
  });

  it("ignores zero or stale client durations when stopping by id", async () => {
    for (const durationSeconds of [0, 12, 9000]) {
      const f = fixture({ durationSeconds: 20, actorUserId: "owner" });
      const stopped = await stopTimeEntryById(
        "ws",
        "entry",
        { endedAt: endedAt.toISOString(), durationSeconds },
        f.executor,
        { contactId: "agent" },
      );
      assert.equal(stopped?.durationSeconds, 435);
      assert.equal(f.get().actorUserId, "owner");
      assert.equal(f.get().actorContactId, null);
      await stopTimeEntryById("ws", "entry", {}, f.executor);
      assert.equal(f.entryUpdates.length, 1);
    }
  });

  it("uses the same calculation when PATCH closes an open timer", async () => {
    for (const supplied of [undefined, 0, 30]) {
      const f = fixture();
      const stopped = await updateTimeEntry(
        "ws",
        "entry",
        {
          endedAt: endedAt.toISOString(),
          ...(supplied === undefined ? {} : { durationSeconds: supplied }),
        },
        f.executor,
        { userId: "user" },
      );
      assert.equal(stopped?.durationSeconds, 435);
      assert.equal(f.get().actorUserId, "user");
    }
  });

  it("preserves manual corrections to an already closed entry", async () => {
    const f = fixture({ endedAt, durationSeconds: 435 });
    const edited = await updateTimeEntry(
      "ws",
      "entry",
      { durationSeconds: 300 },
      f.executor,
      { userId: "user" },
    );
    assert.equal(edited?.durationSeconds, 300);
    assert.equal(f.get().actorUserId, null);
  });
});
