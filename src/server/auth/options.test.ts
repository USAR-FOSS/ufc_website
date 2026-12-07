import assert from "node:assert/strict";
import test from "node:test";
import type { Account, Profile, Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { OIDC_PROVIDER_ID } from "./oidc";
import { createAuthCallbacks, type AuthCallbacksDeps } from "./options";

function baseDeps(overrides: Partial<AuthCallbacksDeps> = {}): AuthCallbacksDeps {
  return {
    oidcClaims: () => null,
    hasUsableGitHubConnection: async () => false,
    findUserByGitHubIdForOidc: async () => null,
    findUserByGitHubIdForJwt: async () => null,
    updateOidcLogin: async () => ({}),
    findLeetCodeUsername: async () => null,
    upsertGitHubUser: async () => ({
      id: "user_1",
      role: "MAINTAINER",
      githubUsername: "octocat",
      leetcodeUsername: "octo-lc",
      hasStoredStats: true,
    }),
    syncGitHubUser: async () => ({
      userId: "user_1",
      syncedAt: new Date().toISOString(),
      activityCount: 0,
      changed: false,
    }),
    enqueueGitHubSync: async () => "msg_gh",
    enqueueLeetCodeSync: async () => "msg_lc",
    firstSyncWaitMs: 30,
    timeoutSyncDelaySeconds: 15,
    ...overrides,
  };
}

test("GitHub signIn + jwt upserts user once and never stores githubAccessToken on JWT", async () => {
  let upserts = 0;
  const queued: Array<{ kind: string; delay?: number }> = [];

  const callbacks = createAuthCallbacks(
    baseDeps({
      upsertGitHubUser: async () => {
        upserts += 1;
        return {
          id: "user_gh",
          role: "ADMIN",
          githubUsername: "octocat",
          leetcodeUsername: "octo-lc",
          hasStoredStats: true,
        };
      },
      enqueueGitHubSync: async (_id, _reason, delay = 0) => {
        queued.push({ kind: "github", delay });
        return "msg_gh";
      },
      enqueueLeetCodeSync: async () => {
        queued.push({ kind: "leetcode" });
        return "msg_lc";
      },
    }),
  );

  const account = { provider: "github", type: "oauth", providerAccountId: "1", access_token: "gho_secret" } as Account;
  const profile = { id: 1, login: "octocat" } as unknown as Profile;

  const allowed = await callbacks.signIn!({ user: { id: "1" }, account, profile });
  assert.equal(allowed, true);
  assert.equal(upserts, 1);
  assert.deepEqual(
    queued.sort((a, b) => a.kind.localeCompare(b.kind)),
    [{ kind: "github", delay: 0 }, { kind: "leetcode" }],
  );

  const token = await callbacks.jwt!({
    token: {} as JWT,
    user: { id: "1" },
    account,
    profile,
    trigger: "signIn",
  });
  assert.equal(upserts, 1);
  assert.equal(token.userId, "user_gh");
  assert.equal(token.role, "ADMIN");
  assert.equal(token.githubUsername, "octocat");
  assert.equal(token.leetcodeUsername, "octo-lc");
  assert.equal("githubAccessToken" in token, false);

  const session = await callbacks.session!({
    session: { user: { id: "" }, expires: "" } as Session,
    user: { id: "user_gh", email: "", emailVerified: null },
    token,
    trigger: "update",
    newSession: {},
  });
  assert.equal((session as Session).user.role, "admin");
});

test("OIDC signIn + jwt queries user once and parallelizes login updates and QStash enqueues", async () => {
  let oidcQueries = 0;
  let jwtQueries = 0;
  const order: string[] = [];
  let releaseAll!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });

  const callbacks = createAuthCallbacks(
    baseDeps({
      oidcClaims: () => ({ githubId: "42", login: "oidc-user", sub: "sub_42" }),
      hasUsableGitHubConnection: async () => true,
      findUserByGitHubIdForOidc: async () => {
        oidcQueries += 1;
        return {
          id: "user_42",
          role: "MAINTAINER",
          githubUsername: "oidc-user",
          leetcodeUsername: "lc-42",
          githubTokenCiphertext: "enc",
          githubTokenUpdatedAt: null,
          githubRefreshTokenCiphertext: null,
          githubTokenExpiresAt: null,
        };
      },
      findUserByGitHubIdForJwt: async () => {
        jwtQueries += 1;
        return null;
      },
      updateOidcLogin: async () => {
        order.push("update:start");
        await barrier;
      },
      enqueueGitHubSync: async () => {
        order.push("gh:start");
        await barrier;
        return "msg_gh";
      },
      enqueueLeetCodeSync: async () => {
        order.push("lc:start");
        await barrier;
        return "msg_lc";
      },
    }),
  );

  const account = { provider: OIDC_PROVIDER_ID, type: "oauth", providerAccountId: "42", access_token: "oidc_tok" } as Account;
  const signInPromise = callbacks.signIn!({ user: { id: "42" }, account, profile: {} as Profile });

  // Wait a tick for all parallel tasks to start before releasing barrier.
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order.sort(), ["gh:start", "lc:start", "update:start"]);
  releaseAll();

  assert.equal(await signInPromise, true);
  assert.equal(oidcQueries, 1);

  const token = await callbacks.jwt!({
    token: {} as JWT,
    user: { id: "42" },
    account,
    profile: {} as Profile,
    trigger: "signIn",
  });
  assert.equal(jwtQueries, 0);
  assert.equal(token.userId, "user_42");
  assert.equal(token.githubUsername, "oidc-user");
  assert.equal(token.leetcodeUsername, "lc-42");
});

test("first-login sync delays fallback queue on timeout and avoids queueing on inline completion", async () => {
  const delays: number[] = [];

  const timeoutCallbacks = createAuthCallbacks(
    baseDeps({
      upsertGitHubUser: async () => ({
        id: "new_1",
        role: "MAINTAINER",
        githubUsername: "newbie",
        leetcodeUsername: null,
        hasStoredStats: false,
      }),
      syncGitHubUser: () => new Promise(() => {}),
      enqueueGitHubSync: async (_id, _reason, delay = 0) => {
        delays.push(delay);
        return "msg";
      },
      firstSyncWaitMs: 20,
      timeoutSyncDelaySeconds: 15,
    }),
  );

  await timeoutCallbacks.signIn!({
    user: { id: "10" },
    account: { provider: "github", type: "oauth", providerAccountId: "10", access_token: "gho_1" } as Account,
    profile: { id: 10, login: "newbie" } as unknown as Profile,
  });
  assert.deepEqual(delays, [15]);

  const inlineDoneDelays: number[] = [];
  const doneCallbacks = createAuthCallbacks(
    baseDeps({
      upsertGitHubUser: async () => ({
        id: "new_2",
        role: "MAINTAINER",
        githubUsername: "fast",
        leetcodeUsername: null,
        hasStoredStats: false,
      }),
      syncGitHubUser: async () => ({ userId: "new_2", syncedAt: new Date().toISOString(), activityCount: 1, changed: true }),
      enqueueGitHubSync: async (_id, _reason, delay = 0) => {
        inlineDoneDelays.push(delay);
        return "msg";
      },
    }),
  );

  await doneCallbacks.signIn!({
    user: { id: "11" },
    account: { provider: "github", type: "oauth", providerAccountId: "11", access_token: "gho_2" } as Account,
    profile: { id: 11, login: "fast" } as unknown as Profile,
  });
  assert.deepEqual(inlineDoneDelays, []);
});
