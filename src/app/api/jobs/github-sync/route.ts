import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { handleGitHubSyncJob } from "@/server/jobs/sync-worker";

export const runtime = "nodejs";
export const maxDuration = 60;

const handler = async (request: Request) => handleGitHubSyncJob(request);

const qstashSigningKeysConfigured = Boolean(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY);

export const POST = qstashSigningKeysConfigured
  ? verifySignatureAppRouter(handler)
  : async () => Response.json({ error: "QStash signing keys are not configured" }, { status: 503 });
