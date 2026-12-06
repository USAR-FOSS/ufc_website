import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { handleLeetCodeSyncJob } from "@/server/jobs/sync-worker";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Pulls one member's or a batch of members' LeetCode numbers and stores them, the same shape of job as the GitHub sync. Called by QStash. */
const handler = async (request: Request) => handleLeetCodeSyncJob(request);

const qstashSigningKeysConfigured = Boolean(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY);

export const POST = qstashSigningKeysConfigured
  ? verifySignatureAppRouter(handler)
  : async () => Response.json({ error: "QStash signing keys are not configured" }, { status: 503 });
