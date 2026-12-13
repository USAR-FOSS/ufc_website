import { defineConfig } from "@playwright/test";

import { sessionSecret } from "./dashboard-session";

const baseURL = "http://127.0.0.1:43133";

export default defineConfig({
  testDir: ".",
  testMatch: "dashboard-polling.spec.ts",
  use: { baseURL, launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } },
  webServer: {
    command: "npm run start -- --hostname 127.0.0.1 --port 43133",
    cwd: process.cwd(),
    timeout: 180_000,
    url: baseURL,
    env: {
      NEXTAUTH_URL: baseURL,
      OIDC_LOGIN: "on",
      OIDC_ISSUER: baseURL,
      OIDC_CLIENT_ID: "dashboard-test",
      OIDC_CLIENT_SECRET: "test-only",
      NEXTAUTH_SECRET: sessionSecret,
      UPSTASH_REDIS_REST_URL: "",
      UPSTASH_REDIS_STATE_REST_URL: "",
      QSTASH_CURRENT_SIGNING_KEY: "",
      QSTASH_NEXT_SIGNING_KEY: "",
      DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
    },
  },
});
