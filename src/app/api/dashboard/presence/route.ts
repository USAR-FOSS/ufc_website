import type { NextRequest } from "next/server";
import { requireSession } from "@/server/auth/session";
import { markWatching, touchSiteActive } from "@/server/features/live/poll-state";
import { json, withApiErrorHandling } from "@/server/http/api";
import { enforceRateLimit } from "@/server/security/rate-limit";

export const POST = withApiErrorHandling(async (request: NextRequest) => {
  const { userId } = await requireSession(request);
  await enforceRateLimit(`dashboard-presence:${userId}`, 6, 60);
  await Promise.all([touchSiteActive(), markWatching(userId)]);
  return json({ success: true }, { headers: { "Cache-Control": "private, no-store" } });
});
