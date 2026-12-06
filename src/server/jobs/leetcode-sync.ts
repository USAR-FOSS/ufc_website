import "server-only";
import { enqueueBatchedJobs, RECONCILE_BATCH_SIZE, type BatchQueueClient, type EnqueueBatchesResult } from "./batch";
import { jobUrl, queue } from "./queue";

export type LeetCodeSyncReason = "login" | "recheck" | "scheduled";

/** Queues a LeetCode sync for one member. It runs in the background, the same way the GitHub sync does. */
export async function enqueueLeetCodeSync(userId: string, reason: LeetCodeSyncReason, delaySeconds = 0) {
  const url = jobUrl("/api/jobs/leetcode-sync");

  if (!queue || !url) {
    console.warn("LeetCode sync queue is not configured; skipping asynchronous sync.");
    return null;
  }

  const result = await queue.publishJSON({
    url,
    body: { userId, reason },
    retries: 3,
    ...(delaySeconds > 0 ? { delay: Math.round(delaySeconds) } : {}),
    // Same rules as the GitHub job: no colons in the ID, and a minute bucket so repeats do not queue duplicate work.
    deduplicationId: `leetcode-sync-${reason}-${userId}-${Math.floor(Date.now() / 60_000)}`,
  });

  return result.messageId;
}

/** Queues staggered batched LeetCode sync jobs so daily reconciliation avoids one HTTP delivery per member. */
export async function enqueueLeetCodeSyncBatches(
  userIds: readonly string[],
  reason: LeetCodeSyncReason = "scheduled",
  options: { batchSize?: number; nowMs?: number; queue?: BatchQueueClient | null; url?: string | null } = {},
): Promise<EnqueueBatchesResult> {
  return enqueueBatchedJobs({
    queue: options.queue !== undefined ? options.queue : queue,
    url: options.url !== undefined ? options.url : jobUrl("/api/jobs/leetcode-sync"),
    userIds,
    reason,
    prefix: "leetcode-sync",
    batchSize: options.batchSize ?? RECONCILE_BATCH_SIZE,
    nowMs: options.nowMs,
    missingConfigWarning: "LeetCode sync queue is not configured; skipping asynchronous sync.",
  });
}
