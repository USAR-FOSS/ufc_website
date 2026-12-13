import type { NextRequest } from "next/server";
import { requireSession } from "@/server/auth/session";
import { getCacheVersions } from "@/server/cache/cache";
import { json, withApiErrorHandling } from "@/server/http/api";

export const GET = withApiErrorHandling(async (request: NextRequest) => {
  await requireSession(request);
  return json({ versions: await getCacheVersions() }, { headers: { "Cache-Control": "private, no-store" } });
});
