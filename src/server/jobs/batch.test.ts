import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  GITHUB_SYNC_CONCURRENCY,
  LEETCODE_SYNC_CONCURRENCY,
  RECONCILE_ACTIVE_DAYS,
  RECONCILE_BATCH_SIZE,
  RECONCILE_ROSTER_CAP,
  batchDeduplicationId,
  chunkIds,
  enqueueBatchedJobs,
  parseSyncJobBody,
  runWithConcurrency,
  spreadBatchDelay,
  type BatchQueueClient,
  type BatchQueuePublishRequest,
} from "./batch";
import { reconcileGitHub, reconcileLeetCode } from "./reconcile";
import { handleGitHubSyncJob, handleLeetCodeSyncJob } from "./sync-worker";
import { MissingGitHubAuthError } from "@/server/features/github/github-sync.service";
import { LeetCodeService } from "@/server/integrations/leetcode.service";

const silence = (t: TestContext) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
};

const jsonRequest = (body: unknown) =>
  new Request("https://fossclub.tech/api/jobs/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const makeIds = (count: number) => Array.from({ length: count }, (_, i) => `user-${i + 1}`);

function createStubQueue() {
  const singleCalls: BatchQueuePublishRequest[] = [];
  const batchCalls: BatchQueuePublishRequest[][] = [];
  let seq = 0;

  const client: BatchQueueClient = {
    async publishJSON(request) {
      singleCalls.push(request);
      return { messageId: `msg-${++seq}` };
    },
    async batchJSON(requests) {
      batchCalls.push(requests);
      return requests.map(() => ({ messageId: `msg-${++seq}` }));
    },
  };

  return { client, singleCalls, batchCalls };
}

test("chunkIds covers empty, single, exact, partial, and duplicate inputs", () => {
  assert.deepEqual(chunkIds([], 10), []);
  assert.deepEqual(chunkIds(["u1"], 10), [["u1"]]);
  assert.deepEqual(chunkIds(makeIds(10), 10), [makeIds(10)]);
  assert.deepEqual(chunkIds(["u1", "u1", "u2", "", "u3"], 2), [["u1", "u2"], ["u3"]]);

  const partial = chunkIds(makeIds(25), 10);
  assert.equal(partial.length, 3);
  assert.deepEqual(
    partial.map((b) => b.length),
    [10, 10, 5],
  );
});

test("spreadBatchDelay staggers multi-batch deliveries up to 10 minutes", () => {
  assert.equal(spreadBatchDelay(0, 1, 10), 0);
  assert.equal(spreadBatchDelay(0, 25, 250), 0);
  assert.equal(spreadBatchDelay(1, 25, 250), 24);
  assert.equal(spreadBatchDelay(24, 25, 250), 576);
  assert.equal(spreadBatchDelay(1, 2, 11), 17);
});

test("batchDeduplicationId uses safe characters and changes across batches", () => {
  const now = 1_700_000_040_000;
  const a1 = batchDeduplicationId("github-sync", "scheduled", ["u1", "u2"], now);
  const a2 = batchDeduplicationId("github-sync", "scheduled", ["u1", "u2"], now + 1_000);
  const b = batchDeduplicationId("github-sync", "scheduled", ["u3", "u4"], now);

  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.doesNotMatch(a1, /:/);
  assert.match(a1, /^github-sync-scheduled-batch-[0-9a-f]{16}-\d+$/);
});

test("enqueueBatchedJobs handles 0, 1, exact, partial, 250-member boundary, and unconfigured queue", async (t) => {
  silence(t);

  const emptyQ = createStubQueue();
  const emptyRes = await enqueueBatchedJobs({
    queue: emptyQ.client,
    url: "https://fossclub.tech/api/jobs/github-sync",
    userIds: [],
    reason: "scheduled",
    prefix: "github-sync",
    missingConfigWarning: "missing",
  });
  assert.deepEqual(emptyRes, { batches: 0, queued: 0, membersQueued: 0, messageIds: [] });
  assert.equal(emptyQ.singleCalls.length, 0);
  assert.equal(emptyQ.batchCalls.length, 0);

  const oneQ = createStubQueue();
  const oneRes = await enqueueBatchedJobs({
    queue: oneQ.client,
    url: "https://fossclub.tech/api/jobs/github-sync",
    userIds: ["u1"],
    reason: "scheduled",
    prefix: "github-sync",
    missingConfigWarning: "missing",
  });
  assert.equal(oneRes.batches, 1);
  assert.equal(oneRes.queued, 1);
  assert.equal(oneRes.membersQueued, 1);
  assert.equal(oneQ.singleCalls.length, 1);
  assert.equal(oneQ.singleCalls[0].delay, undefined);
  assert.deepEqual(oneQ.singleCalls[0].body, { userIds: ["u1"], reason: "scheduled" });

  const exactQ = createStubQueue();
  const exactRes = await enqueueBatchedJobs({
    queue: exactQ.client,
    url: "https://fossclub.tech/api/jobs/leetcode-sync",
    userIds: makeIds(RECONCILE_BATCH_SIZE),
    reason: "scheduled",
    prefix: "leetcode-sync",
    missingConfigWarning: "missing",
  });
  assert.equal(exactRes.batches, 1);
  assert.equal(exactRes.queued, 1);
  assert.equal(exactRes.membersQueued, RECONCILE_BATCH_SIZE);

  const partialQ = createStubQueue();
  const partialRes = await enqueueBatchedJobs({
    queue: partialQ.client,
    url: "https://fossclub.tech/api/jobs/leetcode-sync",
    userIds: makeIds(15),
    reason: "scheduled",
    prefix: "leetcode-sync",
    missingConfigWarning: "missing",
  });
  assert.equal(partialRes.batches, 2);
  assert.equal(partialRes.queued, 2);
  assert.equal(partialRes.membersQueued, 15);
  assert.equal(partialQ.batchCalls.length, 1);
  assert.equal(partialQ.batchCalls[0][0].delay, undefined);
  assert.equal(partialQ.batchCalls[0][1].delay, 23);

  const fullQ = createStubQueue();
  const fullRes = await enqueueBatchedJobs({
    queue: fullQ.client,
    url: "https://fossclub.tech/api/jobs/github-sync",
    userIds: makeIds(RECONCILE_ROSTER_CAP),
    reason: "scheduled",
    prefix: "github-sync",
    missingConfigWarning: "missing",
  });
  assert.equal(fullRes.batches, 25);
  assert.equal(fullRes.queued, 25);
  assert.equal(fullRes.membersQueued, 250);
  assert.equal(fullQ.batchCalls.length, 1);
  assert.equal(fullQ.batchCalls[0].length, 25);
  assert.equal(fullQ.batchCalls[0][24].delay, 576);

  const unconfigured = await enqueueBatchedJobs({
    queue: null,
    url: null,
    userIds: makeIds(12),
    reason: "scheduled",
    prefix: "github-sync",
    missingConfigWarning: "missing",
  });
  assert.deepEqual(unconfigured, { batches: 2, queued: 0, membersQueued: 0, messageIds: [] });
});

test("reconcileGitHub and reconcileLeetCode preserve 30-day window, 250-member cap, and separate member/message counts", async () => {
  const fixedNow = new Date("2026-12-01T22:00:00.000Z");
  const expectedCutoff = new Date(fixedNow.getTime() - RECONCILE_ACTIVE_DAYS * 24 * 60 * 60 * 1000);

  let ghCutoff: Date | undefined;
  let ghTake: number | undefined;
  const ghQ = createStubQueue();

  const ghResult = await reconcileGitHub({
    now: () => fixedNow,
    findUsers: async (activeSince, take) => {
      ghCutoff = activeSince;
      ghTake = take;
      return makeIds(250).map((id) => ({ id }));
    },
    enqueueBatches: (userIds) =>
      enqueueBatchedJobs({
        queue: ghQ.client,
        url: "https://fossclub.tech/api/jobs/github-sync",
        userIds,
        reason: "scheduled",
        prefix: "github-sync",
        missingConfigWarning: "missing",
      }),
  });

  assert.equal(ghCutoff?.getTime(), expectedCutoff.getTime());
  assert.equal(ghTake, 250);
  assert.deepEqual(ghResult, { success: true, candidates: 250, batches: 25, queued: 25, membersQueued: 250 });

  let lcTake: number | undefined;
  const lcQ = createStubQueue();
  const lcResult = await reconcileLeetCode({
    now: () => fixedNow,
    findUsers: async (_activeSince, take) => {
      lcTake = take;
      return makeIds(11).map((id) => ({ id }));
    },
    enqueueBatches: (userIds) =>
      enqueueBatchedJobs({
        queue: lcQ.client,
        url: "https://fossclub.tech/api/jobs/leetcode-sync",
        userIds,
        reason: "scheduled",
        prefix: "leetcode-sync",
        missingConfigWarning: "missing",
      }),
  });

  assert.equal(lcTake, 250);
  assert.deepEqual(lcResult, { success: true, candidates: 11, batches: 2, queued: 2, membersQueued: 11 });
});

test("parseSyncJobBody validates single-user, batched, duplicate-suppressed, and malformed payloads", () => {
  assert.deepEqual(parseSyncJobBody({ userId: "u1", reason: "login" }), {
    ok: true,
    value: { kind: "single", userId: "u1", reason: "login" },
  });
  assert.deepEqual(parseSyncJobBody({ userIds: ["u1", "u1", "u2"], reason: "scheduled" }), {
    ok: true,
    value: { kind: "batch", userIds: ["u1", "u2"], reason: "scheduled" },
  });

  assert.equal(parseSyncJobBody({}).ok, false);
  assert.equal(parseSyncJobBody({ userIds: [] }).ok, false);
  assert.equal(parseSyncJobBody({ userId: "u1", userIds: ["u1"] }).ok, false);
  assert.equal(parseSyncJobBody({ userIds: ["u1", 123] }).ok, false);
});

test("runWithConcurrency enforces the configured upper concurrency bound", async () => {
  let active = 0;
  let peak = 0;

  const out = await runWithConcurrency(makeIds(10), LEETCODE_SYNC_CONCURRENCY, async (id) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return id;
  });

  assert.equal(peak <= LEETCODE_SYNC_CONCURRENCY, true);
  assert.equal(peak, LEETCODE_SYNC_CONCURRENCY);
  assert.deepEqual(out, makeIds(10));
});

test("handleGitHubSyncJob preserves single-user jobs and handles batch concurrency, skipping, and retryable failures", async (t) => {
  silence(t);

  // Legacy single-user login/recheck payload
  const singleRes = await handleGitHubSyncJob(jsonRequest({ userId: "u1", reason: "login" }), {
    syncUser: async (userId) => ({ userId, syncedAt: "2026-12-01T00:00:00.000Z", activityCount: 2, changed: true }),
  });
  assert.equal(singleRes.status, 200);
  const singleJson = (await singleRes.json()) as { success: boolean; reason: string; result: { changed: boolean } };
  assert.equal(singleJson.success, true);
  assert.equal(singleJson.reason, "login");
  assert.equal(singleJson.result.changed, true);

  // Bounded concurrency + duplicate suppression + partial transient failure
  let active = 0;
  let peak = 0;
  const seen: string[] = [];

  const batchRes = await handleGitHubSyncJob(
    jsonRequest({ userIds: ["u1", "u1", "u2", "u3", "u4", "u5", "u6", "u7"], reason: "scheduled" }),
    {
      syncUser: async (userId) => {
        seen.push(userId);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;

        if (userId === "u2") throw new Error("GitHub 503 upstream outage");
        if (userId === "u3") throw new MissingGitHubAuthError();
        if (userId === "u4")
          return { userId, syncedAt: "2026-12-01T00:00:00.000Z", activityCount: 0, changed: false, skipped: "needs-sign-in" };
        if (userId === "u5") return { userId, syncedAt: "2026-12-01T00:00:00.000Z", activityCount: 0, changed: false };
        return { userId, syncedAt: "2026-12-01T00:00:00.000Z", activityCount: 1, changed: true };
      },
    },
  );

  assert.equal(seen.length, 7);
  assert.equal(peak <= GITHUB_SYNC_CONCURRENCY, true);
  assert.equal(batchRes.status, 500);

  const batchJson = (await batchRes.json()) as {
    success: boolean;
    counts: { total: number; synced: number; unchanged: number; skipped: number; failed: number };
    failedUserIds: string[];
  };
  assert.equal(batchJson.success, false);
  assert.deepEqual(batchJson.counts, { total: 7, synced: 3, unchanged: 1, skipped: 2, failed: 1 });
  assert.deepEqual(batchJson.failedUserIds, ["u2"]);
});

test("handleLeetCodeSyncJob keeps single-user behavior, skips unlinked/missing users, and fails only on outages", async (t) => {
  silence(t);

  // Legacy single-user payload
  const singleRes = await handleLeetCodeSyncJob(jsonRequest({ userId: "u1", reason: "recheck" }), {
    findUsers: async () => [{ id: "u1", leetcodeUsername: "alice" }],
    syncUserStats: async () => ({ success: true, stats: { totalSolved: 42 }, changed: true, activityAdded: true }),
    invalidateCaches: async () => {},
  });
  assert.equal(singleRes.status, 200);
  assert.deepEqual(await singleRes.json(), { success: true, reason: "recheck", solved: 42, changed: true });

  // Batch with unlinked user, confirmed-missing profile, unchanged, and changed -> succeeds (200) & invalidates once
  let invalidations = 0;
  let lastActivityFlag = false;
  const okBatchRes = await handleLeetCodeSyncJob(jsonRequest({ userIds: ["u1", "u2", "u3", "u4"], reason: "scheduled" }), {
    findUsers: async () => [
      { id: "u1", leetcodeUsername: null },
      { id: "u2", leetcodeUsername: "ghost" },
      { id: "u3", leetcodeUsername: "bob" },
      { id: "u4", leetcodeUsername: "carol" },
    ],
    syncUserStats: async (userId) => {
      if (userId === "u2") return { skipped: "profile not found" };
      if (userId === "u3") return { success: true, stats: { totalSolved: 10 }, changed: false, activityAdded: false };
      return { success: true, stats: { totalSolved: 20 }, changed: true, activityAdded: true };
    },
    invalidateCaches: async (includeActivity) => {
      invalidations += 1;
      lastActivityFlag = includeActivity;
    },
  });

  assert.equal(okBatchRes.status, 200);
  assert.equal(invalidations, 1);
  assert.equal(lastActivityFlag, true);
  const okJson = (await okBatchRes.json()) as {
    success: boolean;
    counts: { total: number; synced: number; unchanged: number; skipped: number; failed: number };
  };
  assert.equal(okJson.success, true);
  assert.deepEqual(okJson.counts, { total: 4, synced: 1, unchanged: 1, skipped: 2, failed: 0 });

  // Batch with one transient upstream outage still invalidates completed member's caches and returns 500 for retry
  let outageInvalidations = 0;
  const failBatchRes = await handleLeetCodeSyncJob(jsonRequest({ userIds: ["u1", "u2", "u3"], reason: "scheduled" }), {
    findUsers: async () => [
      { id: "u1", leetcodeUsername: "alice" },
      { id: "u2", leetcodeUsername: "bob" },
      { id: "u3", leetcodeUsername: "ghost" },
    ],
    syncUserStats: async (userId) => {
      if (userId === "u2") throw new Error("LeetCode could not be reached for bob");
      if (userId === "u3") return { skipped: "profile not found" };
      return { success: true, stats: { totalSolved: 15 }, changed: true, activityAdded: false };
    },
    invalidateCaches: async () => {
      outageInvalidations += 1;
    },
  });

  assert.equal(failBatchRes.status, 500);
  assert.equal(outageInvalidations, 1);
  const failJson = (await failBatchRes.json()) as {
    success: boolean;
    counts: { total: number; synced: number; unchanged: number; skipped: number; failed: number };
    failedUserIds: string[];
  };
  assert.equal(failJson.success, false);
  assert.deepEqual(failJson.counts, { total: 3, synced: 1, unchanged: 0, skipped: 1, failed: 1 });
  assert.deepEqual(failJson.failedUserIds, ["u2"]);
  const originalFetch = globalThis.fetch;
  try {
    const service = new LeetCodeService();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as { variables?: { username?: string } }) : {};
      if (parsedBody.variables?.username === "ghost") {
        return new Response(JSON.stringify({ errors: [{ message: "That user does not exist." }], data: { matchedUser: null } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("down", { status: 500 });
    }) as typeof fetch;

    const realOutageRes = await handleLeetCodeSyncJob(jsonRequest({ userIds: ["u-ghost", "u-outage"], reason: "scheduled" }), {
      findUsers: async () => [
        { id: "u-ghost", leetcodeUsername: "ghost" },
        { id: "u-outage", leetcodeUsername: "outage" },
      ],
      syncUserStats: (userId, username) => service.syncUserStats(userId, username),
      invalidateCaches: async () => {},
    });

    assert.equal(realOutageRes.status, 500);
    const realOutageJson = (await realOutageRes.json()) as {
      counts: { total: number; synced: number; unchanged: number; skipped: number; failed: number };
      failedUserIds: string[];
    };
    assert.deepEqual(realOutageJson.counts, { total: 2, synced: 0, unchanged: 0, skipped: 1, failed: 1 });
    assert.deepEqual(realOutageJson.failedUserIds, ["u-outage"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("redelivering a partially failed batch keeps completed work consistent and activity keys unique", async (t) => {
  silence(t);

  // Stateful store simulating LeetCodeStats + unique-sourceKey Activity rows across initial delivery and QStash redelivery.
  const statsStore = new Map<string, { easySolved: number; mediumSolved: number; hardSolved: number; totalSolved: number }>();
  const activities = new Map<string, { userId: string; description: string }>();

  const applySolve = async (userId: string, easy: number, medium: number, hard: number) => {
    const prev = statsStore.get(userId);
    const total = easy + medium + hard;
    if (prev && prev.totalSolved === total && prev.easySolved === easy && prev.mediumSolved === medium && prev.hardSolved === hard) {
      return { success: true, stats: { totalSolved: total }, changed: false, activityAdded: false };
    }

    let activityAdded = false;
    if (prev && easy > prev.easySolved) {
      const key = `leetcode:${userId}:easy:${easy}`;
      if (!activities.has(key)) {
        activities.set(key, { userId, description: `Solved ${easy - prev.easySolved} Easy problem(s) on LeetCode` });
      }
      activityAdded = true;
    }

    statsStore.set(userId, { easySolved: easy, mediumSolved: medium, hardSolved: hard, totalSolved: total });
    return { success: true, stats: { totalSolved: total }, changed: true, activityAdded };
  };

  statsStore.set("u1", { easySolved: 5, mediumSolved: 0, hardSolved: 0, totalSolved: 5 });
  statsStore.set("u2", { easySolved: 3, mediumSolved: 0, hardSolved: 0, totalSolved: 3 });

  let attempt = 0;
  const runDelivery = () =>
    handleLeetCodeSyncJob(jsonRequest({ userIds: ["u1", "u2"], reason: "scheduled" }), {
      findUsers: async () => [
        { id: "u1", leetcodeUsername: "alice" },
        { id: "u2", leetcodeUsername: "bob" },
      ],
      syncUserStats: async (userId) => {
        if (userId === "u1") return applySolve("u1", 7, 0, 0);
        if (attempt === 1) throw new Error("LeetCode could not be reached for bob");
        return applySolve("u2", 4, 0, 0);
      },
      invalidateCaches: async () => {},
    });

  // Attempt 1: u1 succeeds (5 -> 7 easy, 1 activity), u2 fails -> 500
  attempt = 1;
  const first = await runDelivery();
  assert.equal(first.status, 500);
  assert.equal(statsStore.get("u1")?.easySolved, 7);
  assert.equal(statsStore.get("u2")?.easySolved, 3);
  assert.equal(activities.size, 1);

  // Attempt 2 (QStash redelivery): u1 is now unchanged (no duplicate activity), u2 succeeds (3 -> 4 easy) -> 200
  attempt = 2;
  const second = await runDelivery();
  assert.equal(second.status, 200);
  const secondJson = (await second.json()) as {
    counts: { total: number; synced: number; unchanged: number; skipped: number; failed: number };
  };
  assert.deepEqual(secondJson.counts, { total: 2, synced: 1, unchanged: 1, skipped: 0, failed: 0 });
  assert.equal(statsStore.get("u1")?.easySolved, 7);
  assert.equal(statsStore.get("u2")?.easySolved, 4);
  assert.equal(activities.size, 2);
});

test("reconcile and sync routes retain QStash signature gating when signing keys are absent", async () => {
  const prevCurrent = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const prevNext = process.env.QSTASH_NEXT_SIGNING_KEY;
  delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  delete process.env.QSTASH_NEXT_SIGNING_KEY;

  try {
    const routes = await Promise.all([
      import("@/app/api/jobs/github-reconcile/route"),
      import("@/app/api/jobs/leetcode-reconcile/route"),
      import("@/app/api/jobs/github-sync/route"),
      import("@/app/api/jobs/leetcode-sync/route"),
    ]);

    for (const route of routes) {
      const response = await route.POST(jsonRequest({ userIds: ["u1"] }));
      assert.equal(response.status, 503);
    }
  } finally {
    if (prevCurrent !== undefined) process.env.QSTASH_CURRENT_SIGNING_KEY = prevCurrent;
    if (prevNext !== undefined) process.env.QSTASH_NEXT_SIGNING_KEY = prevNext;
  }
});
