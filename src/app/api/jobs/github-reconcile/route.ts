import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { reconcileGitHub } from "@/server/jobs/reconcile";

export const runtime = "nodejs";

const handler = async () => Response.json(await reconcileGitHub());

const qstashSigningKeysConfigured = Boolean(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY);

export const POST = qstashSigningKeysConfigured
  ? verifySignatureAppRouter(handler)
  : async () => Response.json({ error: "QStash signing keys are not configured" }, { status: 503 });
