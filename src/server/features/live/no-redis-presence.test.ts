import assert from "node:assert/strict";
import test from "node:test";

test("a no-Redis worker sees a returning member across instances", async (t) => {
  // This file has its own test process. The heartbeat and worker share only the primary database.
  for (const key of Object.keys(process.env)) if (key.startsWith("UPSTASH_REDIS_")) delete process.env[key];
  process.env.DATABASE_URL = "postgresql://unused@localhost/unused";
  process.env.DATABASE_REPLICA_URL = "postgresql://unused@localhost/replica";
  process.env.QSTASH_CURRENT_SIGNING_KEY = process.env.QSTASH_NEXT_SIGNING_KEY = "fixture";
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const stale = new Date(now - 86_400_000);
  const rows = [
    { id: "away", lastActive: stale, liveActiveAt: null },
    { id: "returning", lastActive: stale, liveActiveAt: null },
  ];
  const updateMany = t.mock.fn(async () => ({ count: 1 }));
  const primary = {
    user: {
      updateMany,
      findMany: ({ where, select }: { where: { id?: { in: string[] } }; select: { lastActive?: boolean } }) => {
        if (!where.id) assert.equal(select.lastActive, true);
        return rows.filter((row) => !where.id || where.id.in.includes(row.id));
      },
    },
  };
  Object.assign(globalThis, { prisma: primary, prismaRead: { activity: { groupBy: () => [] }, user: { findMany: () => [] } } });
  const { markWatching, PollState } = await import("./poll-state");
  const { runLivePoll } = await import("./live-poll");
  const state = new PollState();
  for (const row of rows) state.set("cold:due", row.id, String(now + 3_600_000), 3600);
  await state.flush();
  const check = () => runLivePoll({ budgetMs: 0 });
  assert.equal((await check()).checked, 0);

  // Simulate the timestamp committed by the other instance, without calling markWatching in the worker.
  rows[1].lastActive = new Date(now - 149_999);
  const active = await check();
  assert.equal(active.hot, 1);
  assert.equal(active.checked, 1);
  rows[1].lastActive = new Date(now - 150_000);
  assert.equal((await check()).checked, 0);

  await markWatching("returning");
  assert.deepEqual(
    updateMany.mock.calls.map((call) => call.arguments),
    [[{ where: { id: "returning", lastActive: { lte: new Date(now - 60_000) } }, data: { lastActive: new Date(now) } }]],
  );
});
