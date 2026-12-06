import { encode } from "next-auth/jwt";
import type { BrowserContext } from "@playwright/test";

export const sessionSecret = "local-dashboard-polling-test";
export async function signIn(context: BrowserContext, id = "member") {
  const value = await encode({ secret: sessionSecret, token: { sub: id, userId: id, githubUsername: id, role: "member" } });
  await context.addCookies([{ name: "next-auth.session-token", value, url: "http://127.0.0.1:43133", httpOnly: true }]);
}
