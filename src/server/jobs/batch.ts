import "server-only";
import { createHash } from "node:crypto";

/** Maximum eligible members selected per provider during a daily reconcile run. */
export const RECONCILE_ROSTER_CAP = 250;

/** Members active within this many days are included in daily reconciliation. */
export const RECONCILE_ACTIVE_DAYS = 30;

/**
 * Number of member IDs grouped into each QStash job delivery.
 * At 250 members per provider, size 10 yields 25 deliveries per provider (50 total per day).
 * Even under slow upstream timeouts (e.g. LeetCode 8s timeout at concurrency 3), 10 members finish within the 60s route budget.
 */
export const RECONCILE_BATCH_SIZE = 10;

/** Per-member OAuth tokens allow moderate concurrency against GitHub within a batch. */
export const GITHUB_SYNC_CONCURRENCY = 5;

/** LeetCode shares the server IP without user tokens, so batch workers keep concurrency low to avoid rate limits. */
export const LEETCODE_SYNC_CONCURRENCY = 3;

const QSTASH_MAX_BATCH_PUBLISH = 100;
const MAX_STAGGER_SECONDS = 600;

export interface BatchQueuePublishRequest<TBody = unknown> {
  url: string;
  body: TBody;
  retries: number;
  delay?: number;
  deduplicationId: string;
}

export interface BatchQueueClient {
  publishJSON(request: BatchQueuePublishRequest): Promise<{ messageId: string }>;
  batchJSON?(requests: BatchQueuePublishRequest[]): Promise<Array<{ messageId: string }>>;
}

export interface EnqueueBatchesResult {
  batches: number;
  queued: number;
  membersQueued: number;
  messageIds: string[];
}

/** Deduplicates IDs (preserving first-seen order) and groups them into fixed-size batches. */
export function chunkIds(ids: readonly string[], batchSize = RECONCILE_BATCH_SIZE): string[][] {
  const size = Math.max(1, Math.floor(batchSize));
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }

  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    batches.push(unique.slice(i, i + size));
  }
  return batches;
}

/**
 * Spreads batch deliveries across up to ten minutes proportional to roster size, avoiding thundering herds against upstream APIs.
 */
export function spreadBatchDelay(batchIndex: number, totalBatches: number, totalMembers: number): number {
  if (totalBatches <= 1 || batchIndex <= 0) return 0;
  return Math.round(Math.min(MAX_STAGGER_SECONDS, totalMembers * 3) * (batchIndex / totalBatches));
}

/** Builds a QStash-safe deduplication ID (no colons) from the batch member IDs and minute bucket. */
export function batchDeduplicationId(prefix: string, reason: string, userIds: readonly string[], nowMs = Date.now()): string {
  const digest = createHash("sha256").update(userIds.join(",")).digest("hex").slice(0, 16);
  return `${prefix}-${reason}-batch-${digest}-${Math.floor(nowMs / 60_000)}`;
}

/** Runs `task` over `items` with at most `concurrency` active promises at once, preserving input order. */
export async function runWithConcurrency<T, R>(items: readonly T[], concurrency: number, task: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await task(items[index]);
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** Publishes batched sync jobs to QStash using batchJSON when available, returning queued message and member counts separately. */
export async function enqueueBatchedJobs<TReason extends string>(params: {
  queue: BatchQueueClient | null;
  url: string | null;
  userIds: readonly string[];
  reason: TReason;
  prefix: string;
  batchSize?: number;
  nowMs?: number;
  missingConfigWarning: string;
}): Promise<EnqueueBatchesResult> {
  const batches = chunkIds(params.userIds, params.batchSize ?? RECONCILE_BATCH_SIZE);
  if (batches.length === 0) {
    return { batches: 0, queued: 0, membersQueued: 0, messageIds: [] };
  }

  if (!params.queue || !params.url) {
    console.warn(params.missingConfigWarning);
    return { batches: batches.length, queued: 0, membersQueued: 0, messageIds: [] };
  }

  const totalMembers = batches.reduce((sum, batch) => sum + batch.length, 0);
  const nowMs = params.nowMs ?? Date.now();
  const requests: BatchQueuePublishRequest<{ userIds: string[]; reason: TReason }>[] = batches.map((batch, index) => {
    const delay = spreadBatchDelay(index, batches.length, totalMembers);
    return {
      url: params.url!,
      body: { userIds: batch, reason: params.reason },
      retries: 3,
      ...(delay > 0 ? { delay } : {}),
      deduplicationId: batchDeduplicationId(params.prefix, params.reason, batch, nowMs),
    };
  });

  const responses: Array<{ messageId: string }> = [];
  if (requests.length === 1) {
    responses.push(await params.queue.publishJSON(requests[0]));
  } else if (typeof params.queue.batchJSON === "function") {
    for (let i = 0; i < requests.length; i += QSTASH_MAX_BATCH_PUBLISH) {
      const chunk = requests.slice(i, i + QSTASH_MAX_BATCH_PUBLISH);
      const published = await params.queue.batchJSON(chunk);
      responses.push(...published);
    }
  } else {
    const published = await Promise.all(requests.map((request) => params.queue!.publishJSON(request)));
    responses.push(...published);
  }

  const messageIds = responses.map((res) => res.messageId).filter(Boolean);
  const membersQueued = batches.reduce((sum, batch, index) => (responses[index]?.messageId ? sum + batch.length : sum), 0);
  return {
    batches: batches.length,
    queued: messageIds.length,
    membersQueued,
    messageIds,
  };
}

export type ParsedSyncJobBody = { kind: "single"; userId: string; reason?: string } | { kind: "batch"; userIds: string[]; reason?: string };

/** Parses and validates either a single-user `{ userId }` or batched `{ userIds }` sync job payload. */
export function parseSyncJobBody(body: unknown): { ok: true; value: ParsedSyncJobBody } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const record = body as Record<string, unknown>;
  const reason = typeof record.reason === "string" ? record.reason : undefined;
  const hasUserId = record.userId !== undefined;
  const hasUserIds = record.userIds !== undefined;

  if (hasUserId && hasUserIds) {
    return { ok: false, error: "Provide either userId or userIds, not both" };
  }

  if (hasUserIds) {
    if (!Array.isArray(record.userIds) || record.userIds.length === 0) {
      return { ok: false, error: "userIds must be a non-empty array of user IDs" };
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of record.userIds) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        return { ok: false, error: "userIds must contain only non-empty strings" };
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        unique.push(entry);
      }
    }
    return { ok: true, value: { kind: "batch", userIds: unique, reason } };
  }

  if (typeof record.userId === "string" && record.userId.trim().length > 0) {
    return { ok: true, value: { kind: "single", userId: record.userId, reason } };
  }

  return { ok: false, error: "userId or userIds is required" };
}
