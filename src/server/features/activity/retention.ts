import "server-only";
import type { ActivityType, Prisma } from "@prisma/client";

/**
 * How long activity stays in the feeds. Every list hides anything older than this. Only GitHub and LeetCode activity is also deleted: it is
 * re-imported on every sync, so old copies are only clutter. Entries about events and members joining are the club's own record, so their
 * rows are kept.
 *
 * One definition, used by the cleanup job, the GitHub import and every list that shows activity, so they cannot disagree.
 */
export const ACTIVITY_RETENTION_MS = 36 * 60 * 60 * 1000;

/** The kinds of activity that come from a service and so are deleted once they are old. */
export const SERVICE_ACTIVITY_TYPES: ActivityType[] = [
  "COMMIT",
  "PULL_REQUEST",
  "ISSUE",
  "LEETCODE_EASY",
  "LEETCODE_MEDIUM",
  "LEETCODE_HARD",
];

/** Activity created before this moment is too old to show. Service activity this old is not kept or re-imported either. */
export const activityCutoff = () => new Date(Date.now() - ACTIVITY_RETENTION_MS);

/** For lists: only recent activity, of every kind. */
export const notExpired = (): Prisma.ActivityWhereInput => ({ createdAt: { gte: activityCutoff() } });

/** For the cleanup job: exactly the rows to delete, and nothing about events. */
export const expired = (): Prisma.ActivityWhereInput => ({ type: { in: SERVICE_ACTIVITY_TYPES }, createdAt: { lt: activityCutoff() } });
