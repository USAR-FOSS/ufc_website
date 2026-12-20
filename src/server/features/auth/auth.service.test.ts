import assert from "node:assert/strict";
import test from "node:test";
import { createAuthService, type AuthServiceDeps } from "./auth.service";

function makeDeps(overrides: Partial<AuthServiceDeps> = {}) {
  const calls = {
    updateMany: 0,
    findFirst: 0,
    invalidate: [] as string[],
    clearNeedsSignIn: 0,
    clearPollBackoff: 0,
  };

  const deps: AuthServiceDeps = {
    userFindUnique: async () => null,
    userFindFirst: async () => {
      calls.findFirst += 1;
      return null;
    },
    userUpdateMany: async () => {
      calls.updateMany += 1;
      return { count: 0 };
    },
    userUpdate: async ({ where }) => ({
      id: where.id,
      role: "MAINTAINER",
      githubUsername: "octocat",
      leetcodeUsername: "octo-lc",
    }),
    userCreate: async () => ({
      id: "user_new",
      role: "MAINTAINER",
      githubUsername: "octocat",
      leetcodeUsername: null,
    }),
    clearNeedsSignIn: async () => {
      calls.clearNeedsSignIn += 1;
    },
    clearPollBackoff: async () => {
      calls.clearPollBackoff += 1;
    },
    invalidateCache: async (...namespaces) => {
      calls.invalidate.push(...namespaces);
    },
    encryptToken: (value) => `enc:${value}`,
    ...overrides,
  };

  return { deps, calls };
}

test("unchanged returning login skips updateMany, email findFirst, and members cache invalidation", async (t) => {
  t.mock.method(console, "info", () => {});

  const { deps, calls } = makeDeps({
    userFindUnique: async () => ({
      id: "user_1",
      name: "The Octocat",
      email: "octocat@example.com",
      avatar: "https://avatars.githubusercontent.com/u/1",
      githubUsername: "octocat",
      role: "MAINTAINER",
      leetcodeUsername: "octo-lc",
      githubStats: { id: "stats_1" },
    }),
  });

  const user = await createAuthService(deps).upsertGitHubUser(
    {
      id: 1,
      login: "octocat",
      name: "The Octocat",
      email: "octocat@example.com",
      avatar_url: "https://avatars.githubusercontent.com/u/1",
    },
    "gho_tok",
  );

  assert.equal(user.hasStoredStats, true);
  assert.equal(calls.updateMany, 0);
  assert.equal(calls.findFirst, 0);
  assert.deepEqual(calls.invalidate, []);
  assert.equal(calls.clearNeedsSignIn, 1);
  assert.equal(calls.clearPollBackoff, 1);
});

test("changed githubUsername or new user checks uniqueness and invalidates members cache", async (t) => {
  t.mock.method(console, "info", () => {});

  const { deps, calls } = makeDeps({
    userFindUnique: async () => ({
      id: "user_1",
      name: "The Octocat",
      email: "octocat@example.com",
      avatar: "https://avatars.githubusercontent.com/u/1",
      githubUsername: "old-octocat",
      role: "MAINTAINER",
      leetcodeUsername: null,
      githubStats: null,
    }),
  });

  const updated = await createAuthService(deps).upsertGitHubUser(
    {
      id: 1,
      login: "new-octocat",
      name: "The Octocat",
      email: "octocat@example.com",
      avatar_url: "https://avatars.githubusercontent.com/u/1",
    },
    "gho_tok",
  );

  assert.equal(updated.hasStoredStats, false);
  assert.equal(calls.updateMany, 1);
  assert.equal(calls.findFirst, 0);
  assert.deepEqual(calls.invalidate, ["members"]);

  const fresh = makeDeps();
  const created = await createAuthService(fresh.deps).upsertGitHubUser(
    { id: 2, login: "newcomer", name: "Newcomer", email: "new@example.com", avatar_url: null },
    "gho_new",
  );
  assert.equal(created.hasStoredStats, false);
  assert.equal(fresh.calls.updateMany, 1);
  assert.equal(fresh.calls.findFirst, 2); // email link fallback + conflict check
  assert.deepEqual(fresh.calls.invalidate, ["members"]);
});
