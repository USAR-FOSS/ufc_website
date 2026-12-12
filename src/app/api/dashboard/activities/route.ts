import type { NextRequest } from "next/server";
import { dashboardVersion, getOrSetCached } from "@/server/cache/cache";
import { requireSession } from "@/server/auth/session";
import { prisma } from "@/server/db/prisma";
import { notExpired } from "@/server/features/activity/retention";
import { versionedJson, withApiErrorHandling } from "@/server/http/api";

export const GET = withApiErrorHandling(async (request: NextRequest) => {
  const session = await requireSession(request);
  const version = dashboardVersion(request);
  const { searchParams } = new URL(request.url);
  const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 10, 1), 50);
  const offset = Math.max(Number(searchParams.get("offset")) || 0, 0);
  const payload = await getOrSetCached("activity-feed", `user:${session.userId}:${limit}:${offset}`, 30, version, async () => {
    // Hide GitHub and LeetCode activity that has expired, even if the cleanup has not got to it yet. Event activity always shows.
    const where = { userId: session.userId, ...notExpired() };
    const [activities, total] = await Promise.all([
      prisma.activity.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limit,
        skip: offset,
        include: { event: { select: { title: true } } },
      }),
      prisma.activity.count({ where }),
    ]);

    const formattedActivities = activities.map((activity) => ({
      id: activity.id,
      type: activity.type.toLowerCase(),
      message: activity.description,
      repo: (activity.metadata as { repo?: string } | null)?.repo || null,
      target: activity.event?.title || (activity.type.startsWith("LEETCODE") ? "LeetCode" : "GitHub"),
      time: timeAgo(activity.createdAt),
      timestamp: activity.createdAt.toISOString(),
      metadata: activity.metadata,
    }));

    return {
      success: true,
      activities: formattedActivities,
      total,
      hasMore: offset + formattedActivities.length < total,
      nextCursor: offset + formattedActivities.length < total ? offset + formattedActivities.length : null,
    };
  });

  return versionedJson(payload.value, payload.version);
});

function timeAgo(date: Date) {
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} minutes ago`;
  if (minutes < 1_440) return `${Math.floor(minutes / 60)} hours ago`;
  return `${Math.floor(minutes / 1_440)} days ago`;
}
