import "server-only";
import { invalidateCache } from "@/server/cache/cache";
import { prisma } from "@/server/db/prisma";
import { MissingGitHubAuthError, syncGitHubUser } from "@/server/features/github/github-sync.service";
import { leetcodeService } from "@/server/integrations/leetcode.service";
import { GITHUB_SYNC_CONCURRENCY, LEETCODE_SYNC_CONCURRENCY, parseSyncJobBody, runWithConcurrency } from "./batch";

export type BatchMemberOutcome =
  | { userId: string; status: "synced" | "unchanged"; changed: boolean; activityCount?: number; solved?: number }
  | { userId: string; status: "skipped"; skipped: string }
  | { userId: string; status: "failed"; error: string };

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function summarizeBatchResponse(results: BatchMemberOutcome[], reason: string | undefined) {
  const counts = {
    total: results.length,
    synced: results.filter((r) => r.status === "synced").length,
    unchanged: results.filter((r) => r.status === "unchanged").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
  };
  const failedUserIds = results.filter((r) => r.status === "failed").map((r) => r.userId);
  const ok = counts.failed === 0;

  return Response.json(
    {
      success: ok,
      reason,
      counts,
      ...(failedUserIds.length > 0 ? { failedUserIds } : {}),
      results,
    },
    { status: ok ? 200 : 500 },
  );
}

async function readParsedJobBody(request: Request) {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false as const, response: Response.json({ error: "Invalid JSON body" }, { status: 400 }) };
  }

  const parsed = parseSyncJobBody(raw);
  if (!parsed.ok) {
    return { ok: false as const, response: Response.json({ error: parsed.error }, { status: 400 }) };
  }
  return { ok: true as const, value: parsed.value };
}

export interface GitHubSyncWorkerDeps {
  syncUser: (userId: string) => Promise<Awaited<ReturnType<typeof syncGitHubUser>>>;
  concurrency?: number;
}

/** Handles both legacy single-user and batched GitHub sync deliveries with bounded concurrency and retryable failures. */
export async function handleGitHubSyncJob(request: Request, deps: Partial<GitHubSyncWorkerDeps> = {}): Promise<Response> {
  const parsed = await readParsedJobBody(request);
  if (!parsed.ok) return parsed.response;

  const syncUser = deps.syncUser ?? syncGitHubUser;
  const payload = parsed.value;

  if (payload.kind === "single") {
    const result = await syncUser(payload.userId);
    return Response.json({ success: true, reason: payload.reason, result });
  }

  const concurrency = deps.concurrency ?? GITHUB_SYNC_CONCURRENCY;
  const results = await runWithConcurrency(payload.userIds, concurrency, async (userId): Promise<BatchMemberOutcome> => {
    try {
      const result = await syncUser(userId);
      if ("skipped" in result && result.skipped) {
        return { userId, status: "skipped", skipped: result.skipped };
      }
      return {
        userId,
        status: result.changed ? "synced" : "unchanged",
        changed: result.changed,
        activityCount: result.activityCount,
      };
    } catch (error) {
      if (error instanceof MissingGitHubAuthError) {
        return { userId, status: "skipped", skipped: "missing" };
      }
      console.error(`GitHub batch sync failed for member ${userId}:`, error);
      return { userId, status: "failed", error: errorMessage(error) };
    }
  });

  return summarizeBatchResponse(results, payload.reason);
}

export interface LeetCodeUserRecord {
  id: string;
  leetcodeUsername: string | null;
}

export interface LeetCodeSyncWorkerDeps {
  findUsers: (userIds: readonly string[]) => Promise<LeetCodeUserRecord[]>;
  syncUserStats: (
    userId: string,
    leetcodeUsername: string,
  ) => Promise<{ skipped: string } | { success: boolean; stats: { totalSolved: number }; changed: boolean; activityAdded: boolean }>;
  invalidateCaches: (includeActivityFeed: boolean) => Promise<void>;
  concurrency?: number;
}

const defaultInvalidateLeetCodeCaches = (includeActivityFeed: boolean) =>
  invalidateCache("dashboard", "leaderboard", "members", ...(includeActivityFeed ? (["activity-feed"] as const) : []));

/** Handles both legacy single-user and batched LeetCode sync deliveries with bounded concurrency and single batch cache invalidation. */
export async function handleLeetCodeSyncJob(request: Request, deps: Partial<LeetCodeSyncWorkerDeps> = {}): Promise<Response> {
  const parsed = await readParsedJobBody(request);
  if (!parsed.ok) return parsed.response;

  const findUsers =
    deps.findUsers ??
    ((userIds) =>
      prisma.user.findMany({
        where: { id: { in: [...userIds] } },
        select: { id: true, leetcodeUsername: true },
      }));
  const syncUserStats = deps.syncUserStats ?? ((userId, username) => leetcodeService.syncUserStats(userId, username));
  const invalidateCaches = deps.invalidateCaches ?? defaultInvalidateLeetCodeCaches;
  const payload = parsed.value;

  if (payload.kind === "single") {
    const [user] = await findUsers([payload.userId]);

    // Unlinked since the job was queued: nothing to do, and no point having QStash retry it.
    if (!user?.leetcodeUsername) {
      return Response.json({ success: true, reason: payload.reason, skipped: "no LeetCode username" });
    }

    const result = await syncUserStats(user.id, user.leetcodeUsername);

    // LeetCode says this username is gone: there is nothing to fetch, and nothing for QStash to retry. (An outage still throws, so that one is
    // retried.)
    if ("skipped" in result) {
      return Response.json({ success: true, reason: payload.reason, skipped: result.skipped });
    }

    // Caches are only cleared when the database really changed.
    if (result.changed) await invalidateCaches(result.activityAdded);

    return Response.json({ success: true, reason: payload.reason, solved: result.stats.totalSolved, changed: result.changed });
  }

  const users = await findUsers(payload.userIds);
  const usersById = new Map(users.map((user) => [user.id, user]));
  const concurrency = deps.concurrency ?? LEETCODE_SYNC_CONCURRENCY;

  let anyChanged = false;
  let anyActivityAdded = false;

  const results = await runWithConcurrency(payload.userIds, concurrency, async (userId): Promise<BatchMemberOutcome> => {
    const user = usersById.get(userId);
    if (!user?.leetcodeUsername) {
      return { userId, status: "skipped", skipped: "no LeetCode username" };
    }

    try {
      const result = await syncUserStats(user.id, user.leetcodeUsername);
      if ("skipped" in result) {
        return { userId, status: "skipped", skipped: result.skipped };
      }

      if (result.changed) {
        anyChanged = true;
        if (result.activityAdded) anyActivityAdded = true;
      }

      return {
        userId,
        status: result.changed ? "synced" : "unchanged",
        changed: result.changed,
        solved: result.stats.totalSolved,
      };
    } catch (error) {
      console.error(`LeetCode batch sync failed for member ${userId}:`, error);
      return { userId, status: "failed", error: errorMessage(error) };
    }
  });

  if (anyChanged) {
    await invalidateCaches(anyActivityAdded);
  }

  return summarizeBatchResponse(results, payload.reason);
}
