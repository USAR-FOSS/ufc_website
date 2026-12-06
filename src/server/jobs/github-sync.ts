import "server-only";
import { enqueueBatchedJobs, RECONCILE_BATCH_SIZE, type BatchQueueClient, type EnqueueBatchesResult } from "./batch";
import { jobUrl, queue } from "./queue";

export type GitHubSyncReason = "login" | "recheck" | "scheduled" | "webhook";

/** `delaySeconds` holds the job back that long, so a batch of them can be spread out instead of hitting GitHub all at the same moment. */
export async function enqueueGitHubSync(userId: string, reason: GitHubSyncReason, delaySeconds = 0) {
  const url = jobUrl("/api/jobs/github-sync");

  if (!queue || !url) {
    console.warn("GitHub sync queue is not configured; skipping asynchronous sync.");
    return null;
  }

  const result = await queue.publishJSON({
    url,
    body: { userId, reason },
    retries: 3,
    ...(delaySeconds > 0 ? { delay: Math.round(delaySeconds) } : {}),
    // QStash rejects colons in deduplication IDs. Keep the minute bucket so
    // repeated sign-ins do not enqueue duplicate work, using only safe chars.
    deduplicationId: `github-sync-${reason}-${userId}-${Math.floor(Date.now() / 60_000)}`,
  });

  return result.messageId;
}

/** Queues staggered batched GitHub sync jobs so daily reconciliation avoids one HTTP delivery per member. */
export async function enqueueGitHubSyncBatches(
  userIds: readonly string[],
  reason: GitHubSyncReason = "scheduled",
  options: { batchSize?: number; nowMs?: number; queue?: BatchQueueClient | null; url?: string | null } = {},
): Promise<EnqueueBatchesResult> {
  return enqueueBatchedJobs({
    queue: options.queue !== undefined ? options.queue : queue,
    url: options.url !== undefined ? options.url : jobUrl("/api/jobs/github-sync"),
    userIds,
    reason,
    prefix: "github-sync",
    batchSize: options.batchSize ?? RECONCILE_BATCH_SIZE,
    nowMs: options.nowMs,
    missingConfigWarning: "GitHub sync queue is not configured; skipping asynchronous sync.",
  });
}
