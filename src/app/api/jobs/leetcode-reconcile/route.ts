import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { reconcileLeetCode } from "@/server/jobs/reconcile";

export const runtime = "nodejs";

/** Queues staggered LeetCode sync batches for active members who have linked an account. Run on a schedule by QStash, like the GitHub one. */
const handler = async () => Response.json(await reconcileLeetCode());

const qstashSigningKeysConfigured = Boolean(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY);

export const POST = qstashSigningKeysConfigured
  ? verifySignatureAppRouter(handler)
  : async () => Response.json({ error: "QStash signing keys are not configured" }, { status: 503 });
