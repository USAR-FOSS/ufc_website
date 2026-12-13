import "server-only";
import { prisma } from "@/server/db/prisma";
import { RECONCILE_ACTIVE_DAYS, RECONCILE_ROSTER_CAP, type EnqueueBatchesResult } from "./batch";
import { enqueueGitHubSyncBatches } from "./github-sync";
import { enqueueLeetCodeSyncBatches } from "./leetcode-sync";

export interface ReconcileDeps {
  now?: () => Date;
  findUsers: (activeSince: Date, take: number) => Promise<Array<{ id: string }>>;
  enqueueBatches: (userIds: readonly string[]) => Promise<EnqueueBatchesResult>;
}

export interface ReconcileSummary {
  success: true;
  candidates: number;
  batches: number;
  queued: number;
  membersQueued: number;
}

/** Runs daily reconciliation for one provider using its eligibility query and batched queue publisher. */
export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const activeSince = new Date(now.getTime() - RECONCILE_ACTIVE_DAYS * 24 * 60 * 60 * 1000);
  const users = await deps.findUsers(activeSince, RECONCILE_ROSTER_CAP);
  const result = await deps.enqueueBatches(users.map((user) => user.id));

  return {
    success: true,
    candidates: users.length,
    batches: result.batches,
    queued: result.queued,
    membersQueued: result.membersQueued,
  };
}

/** Selects up to 250 recently active members with a GitHub token and queues staggered batch syncs. */
export function reconcileGitHub(deps: Partial<ReconcileDeps> = {}): Promise<ReconcileSummary> {
  return runReconcile({
    now: deps.now,
    findUsers:
      deps.findUsers ??
      ((activeSince, take) =>
        prisma.user.findMany({
          where: {
            lastActive: { gte: activeSince },
            githubTokenCiphertext: { not: null },
          },
          select: { id: true },
          take,
        })),
    enqueueBatches: deps.enqueueBatches ?? ((userIds) => enqueueGitHubSyncBatches(userIds, "scheduled")),
  });
}

/** Selects up to 250 recently active members with a linked LeetCode username and queues staggered batch syncs. */
export function reconcileLeetCode(deps: Partial<ReconcileDeps> = {}): Promise<ReconcileSummary> {
  return runReconcile({
    now: deps.now,
    findUsers:
      deps.findUsers ??
      ((activeSince, take) =>
        prisma.user.findMany({
          where: {
            lastActive: { gte: activeSince },
            leetcodeUsername: { not: null },
          },
          select: { id: true },
          take,
        })),
    enqueueBatches: deps.enqueueBatches ?? ((userIds) => enqueueLeetCodeSyncBatches(userIds, "scheduled")),
  });
}
