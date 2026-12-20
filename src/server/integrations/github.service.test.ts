import { afterEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { GitHubService } from "./github.service";
import { OrgGitHubService } from "./github-org.service";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const silence = (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("fetchUserSnapshot consolidates profile, languages, calendar, and PR/issue counts into one GraphQL request", async () => {
  const requests: Array<{ url: string; hasSignal: boolean }> = [];
  const recentDate = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    requests.push({ url, hasSignal: Boolean(init?.signal) });

    if (url.endsWith("/graphql")) {
      return jsonResponse({
        data: {
          user: {
            login: "octocat",
            name: "The Octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
            bio: "Mascot",
            location: "SF",
            websiteUrl: "https://github.blog",
            company: "@github",
            createdAt: "2011-01-25T18:44:36Z",
            updatedAt: "2026-12-01T00:00:00Z",
            followers: { totalCount: 42 },
            following: { totalCount: 7 },
            publicRepos: { totalCount: 12 },
            recentRepos: {
              nodes: [
                {
                  languages: {
                    edges: [
                      { size: 750, node: { name: "TypeScript" } },
                      { size: 250, node: { name: "CSS" } },
                    ],
                  },
                },
                {
                  languages: {
                    edges: [{ size: 1000, node: { name: "TypeScript" } }],
                  },
                },
              ],
            },
            contributionsCollection: {
              contributionCalendar: {
                totalContributions: 15,
                weeks: [
                  {
                    contributionDays: [
                      { date: "2026-12-06", contributionCount: 0 },
                      { date: "2026-12-07", contributionCount: 6 },
                    ],
                  },
                ],
              },
            },
            recentCommits: {
              commitContributionsByRepository: [{ repository: { nameWithOwner: "USAR-FOSS/ufc_website" } }],
            },
          },
          prs: { issueCount: 4 },
          issues: { issueCount: 2 },
        },
      });
    }

    if (url.includes("/users/octocat/events/public")) {
      return jsonResponse([
        {
          id: "evt-1",
          type: "PushEvent",
          repo: { name: "USAR-FOSS/ufc_website" },
          created_at: recentDate,
          payload: { head: "abc123", commits: [{ message: "Consolidate GraphQL snapshot\n\ndetails" }] },
        },
      ]);
    }

    if (url.includes("/repos/USAR-FOSS/ufc_website/commits")) {
      return jsonResponse([
        {
          sha: "abc123",
          commit: { message: "Consolidate GraphQL snapshot", author: { date: recentDate } },
        },
        {
          sha: "def456",
          commit: { message: "Second direct commit", author: { date: recentDate } },
        },
      ]);
    }

    throw new Error(`Unexpected GitHub request: ${url}`);
  }) as typeof fetch;

  const service = new GitHubService("gho_test");
  const { profile, contributions } = await service.fetchUserSnapshot("octocat");

  assert.equal(requests.filter((r) => r.url.endsWith("/graphql")).length, 1, "expected exactly 1 GraphQL call");
  assert.equal(
    requests.some((r) => r.url.includes("/users/octocat?") || r.url.endsWith("/users/octocat") || r.url.includes("/languages")),
    false,
    "expected zero REST user profile, repo pagination, or listLanguages calls",
  );
  assert.ok(
    requests.every((r) => r.hasSignal),
    "expected every Octokit request to carry a timeout signal",
  );

  assert.equal(profile.username, "octocat");
  assert.equal(profile.public_repos, 12);
  assert.equal(profile.followers, 42);
  assert.equal(contributions.totalCommits, 15);
  assert.equal(contributions.totalPRs, 4);
  assert.equal(contributions.totalIssues, 2);
  assert.deepEqual(contributions.languages, { TypeScript: 88, CSS: 13 });
  assert.deepEqual(contributions.contributionCalendar, [
    { date: "2026-12-06", count: 0, level: 0 },
    { date: "2026-12-07", count: 6, level: 3 },
  ]);
  assert.deepEqual(
    contributions.recentActivity.map((a) => a.sourceId),
    ["commit:abc123", "commit:def456"],
  );
});

test("fetchUserSnapshot throws when profile is missing or GraphQL data is incomplete", async (t) => {
  silence(t);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.endsWith("/graphql")) return jsonResponse({ data: { user: null } });
    return jsonResponse([]);
  }) as typeof fetch;

  await assert.rejects(() => new GitHubService("gho_test").fetchUserSnapshot("missing"), /GitHub profile not found/);

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.endsWith("/graphql")) {
      return jsonResponse({
        data: {
          user: { login: "octocat", contributionsCollection: { contributionCalendar: { totalContributions: 1, weeks: [] } } },
          prs: {},
          issues: { issueCount: 0 },
        },
      });
    }
    return jsonResponse([]);
  }) as typeof fetch;

  await assert.rejects(() => new GitHubService("gho_test").fetchUserSnapshot("octocat"), /Incomplete GitHub contribution snapshot/);
});

test("GitHubService and OrgGitHubService abort stalled requests on timeout", async (t) => {
  silence(t);

  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal, "expected AbortSignal on fetch");
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const keepAlive = setTimeout(() => {}, 1_000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        },
        { once: true },
      );
    })) as typeof fetch;

  await assert.rejects(
    () => new GitHubService("gho_test", { timeoutMs: 25 }).probe("octocat"),
    (err: Error) => /timeout|aborted|AbortError|TimeoutError/i.test(`${err.name} ${err.message}`),
  );
  await assert.rejects(
    () => new OrgGitHubService("gho_test", "USAR-FOSS", { timeoutMs: 25 }).getOrgRepos(),
    (err: Error) => /timeout|aborted|AbortError|TimeoutError/i.test(`${err.name} ${err.message}`),
  );
});
