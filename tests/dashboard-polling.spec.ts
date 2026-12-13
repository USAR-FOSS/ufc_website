import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./dashboard-session";

const minute = 60_000;

async function advanceMinute(page: Page) {
  await page.clock.fastForward(minute);
}

async function visibility(page: Page, state: "hidden" | "visible") {
  await page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

async function fixture(page: Page, linked = false) {
  const user = { id: "member", name: "First Member", role: "member", githubUsername: "member", leetcodeUsername: linked ? "member" : "" };
  const versions: Record<string, number> = { dashboard: 0, "activity-feed": 0, events: 0, members: 0, leaderboard: 0 };
  const version = (name: string) => (versions[name] === undefined ? undefined : { "X-Dashboard-Version": String(versions[name]) });
  const state = { value: "101", synced: true, failStats: false, signedIn: true, user, versions };
  const counts = { versions: 0, presence: 0, stats: 0, activity: 0, github: 0, leetcode: 0, stream: 0 };
  await page.context().route(
    (url) => url.hostname !== "127.0.0.1",
    (route) => route.abort(),
  );
  await signIn(page.context());
  await page.clock.install();
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    switch (path) {
      case "/api/auth/session":
        return route.fulfill({ json: state.signedIn ? { user, expires: "2099-01-01T00:00:00Z" } : {} });
      case "/api/dashboard/versions":
        counts.versions++;
        return route.fulfill({ json: { versions } });
      case "/api/dashboard/presence":
        counts.presence++;
        return route.fulfill({ json: { success: true } });
      case "/api/dashboard/stats":
        counts.stats++;
        if (state.failStats) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          headers: version("dashboard"),
          json: { stats: { totalCommits: { value: state.value, icon: "GitCommit" } }, lastSynced: state.synced ? "2026-01-01" : null },
        });
      case "/api/dashboard/activities":
        counts.activity++;
        return route.fulfill({
          headers: version("activity-feed"),
          json: { activities: [{ type: "commit", message: `Activity ${counts.activity}` }], total: 1 },
        });
      case "/api/github/contributions":
        counts.github++;
        return route.fulfill({ headers: version("dashboard"), json: { contributions: [] } });
      case "/api/leetcode/submissions":
        counts.leetcode++;
        return route.fulfill({ headers: version("dashboard"), json: { submissions: [] } });
      case "/api/stream/dashboard":
        counts.stream++;
        return route.abort();
      default:
        return route.fallback();
    }
  });
  return { state, counts };
}

for (const path of ["/dashboard", "/dashboard/settings"]) {
  test(`local sign-out from ${path} reaches the shared session even with a slow redirect`, async ({ page, context, baseURL }) => {
    const { state } = await fixture(page);
    await page.route("**/api/leetcode/link", (route) => route.fulfill({ json: { username: null } }));
    await page.route("**/api/auth/signout", async (route) => {
      state.signedIn = false;
      await route.continue();
    });
    await page.route("**/api/auth/oidc-logout", async (route) => {
      // Give the layout time to observe NextAuth clearing this tab's session.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await route.continue();
    });
    await page.goto(path);
    const buttons = page.getByRole("button", { name: "Sign out", exact: true });
    await expect(buttons).toHaveCount(path === "/dashboard" ? 1 : 2);
    const logout = page.waitForRequest("**/api/auth/oidc-logout");
    await buttons.last().click();
    await logout;
    await expect(page).toHaveURL(
      `${baseURL}/session/end?client_id=dashboard-test&post_logout_redirect_uri=${encodeURIComponent(baseURL + "/")}`,
    );
    expect((await context.cookies()).some((cookie) => cookie.name === "next-auth.session-token")).toBe(false);
  });
}

test("widgets render while the initial versions request is still pending", async ({ page }) => {
  const { counts } = await fixture(page, true);
  const release = Promise.withResolvers<void>();
  await page.route("**/api/dashboard/versions", async (route) => {
    await release.promise;
    await route.fallback();
  });
  try {
    await page.goto("/dashboard");
    await expect(page.getByText("101", { exact: true })).toBeVisible({ timeout: 3000 });
    await expect.poll(() => counts.github + counts.leetcode + counts.activity).toBe(3);
  } finally {
    release.resolve();
  }
  await expect.poll(() => counts.versions).toBe(1);
  await advanceMinute(page);
  await expect.poll(() => counts.versions).toBe(2);
  expect(counts.stats).toBe(1);
});

test("a permanent widget error needs an explicit retry even after a version change", async ({ page }) => {
  const { state, counts } = await fixture(page);
  let attempts = 0;
  await page.route("**/api/dashboard/stats", (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 400, json: {} }) : route.fallback();
  });
  await page.goto("/dashboard");
  const retry = page.getByRole("button", { name: /try again|retry/i });
  await expect(retry).toBeVisible();
  state.versions.dashboard++;
  state.versions["activity-feed"]++;
  await advanceMinute(page);
  await expect.poll(() => counts.activity).toBe(2);
  expect(attempts).toBe(1);
  await retry.click();
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
});

test("quick tab switches share a check and only a successful heartbeat counts", async ({ page }) => {
  const { counts } = await fixture(page);
  await page.route("**/api/dashboard/presence", (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
  const failed = page.waitForResponse((r) => r.url().endsWith("/presence") && r.status() === 500);
  await page.goto("/dashboard");
  await failed;
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  for (let i = 0; i < 10; i++) {
    await visibility(page, "hidden");
    await visibility(page, "visible");
  }
  expect(counts.versions).toBe(1);
  await page.clock.fastForward(6000);
  await expect.poll(() => counts.versions).toBe(2);
  await expect.poll(() => counts.presence).toBe(1);
  await visibility(page, "hidden");
  await page.clock.fastForward(10_000);
  await visibility(page, "visible");
  await expect.poll(() => counts.versions).toBe(3);
  expect(counts.presence).toBe(1);
});

for (const linked of [false, true]) {
  test(`overview loads each mounted resource once (LeetCode linked: ${linked})`, async ({ page }) => {
    const { state, counts } = await fixture(page, linked);
    let phase = "mount";
    const requests: { phase: string; method: string; path: string }[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/") && !path.startsWith("/api/auth/")) requests.push({ phase, method: request.method(), path });
    });
    await page.goto("/dashboard");
    await expect(page.getByText("101", { exact: true })).toBeVisible();
    await expect.poll(() => counts.github + counts.leetcode).toBe(linked ? 2 : 1);
    phase = "visible for one minute";
    await advanceMinute(page);
    await expect.poll(() => counts.versions).toBe(2);
    expect(counts).toEqual({ versions: 2, presence: 2, stats: 1, activity: 1, github: 1, leetcode: linked ? 1 : 0, stream: 0 });
    phase = "hidden for two minutes";
    await visibility(page, "hidden");
    await page.clock.fastForward(2 * minute);
    expect(counts.versions).toBe(2);
    expect(counts.presence).toBe(2);
    state.value = "202";
    state.versions.dashboard++;
    phase = "resume after a dashboard write";
    await visibility(page, "visible");
    await expect(page.getByText("202", { exact: true })).toBeVisible();
    expect(counts.versions).toBe(3);
    expect(counts.activity).toBe(1);
    expect(counts.presence).toBe(3);
    phase = "offline for two minutes";
    await page.context().setOffline(true);
    await page.clock.fastForward(2 * minute);
    expect(counts.versions).toBe(3);
    phase = "reconnect";
    await page.context().setOffline(false);
    await expect.poll(() => counts.versions).toBe(4);
    await expect.poll(() => counts.presence).toBe(4);
    await test.info().attach(`dashboard-requests-leetcode-${linked}`, {
      body: JSON.stringify({ linked, counts, requests }, null, 2),
      contentType: "application/json",
    });
  });
}

for (const first of ["stats", "versions"]) {
  test(`a concurrent write is reconciled when ${first} arrives first`, async ({ page }) => {
    const { state, counts } = await fixture(page);
    const release = Promise.withResolvers<void>();
    const versions = page.waitForResponse("**/api/dashboard/versions");
    await page.route("**/api/dashboard/versions", async (route) => {
      if (first === "stats") await release.promise;
      await route.fallback();
    });
    state.versions.dashboard = 1;
    await page.route(
      "**/api/dashboard/stats",
      async (route) => {
        if (first === "versions") await versions;
        await route.fulfill({
          headers: { "X-Dashboard-Version": "0" },
          json: { stats: { totalCommits: { value: "older", icon: "GitCommit" } }, lastSynced: "2026-01-01" },
        });
      },
      { times: 1 },
    );
    await page.goto("/dashboard");
    if (first === "stats") await expect(page.getByText("older", { exact: true })).toBeVisible();
    release.resolve();
    await expect(page.getByText("101", { exact: true })).toBeVisible();
    await advanceMinute(page);
    await expect.poll(() => counts.versions).toBe(2);
    expect(counts.stats).toBe(1); // only the one correction went through the normal fixture
    expect(counts.activity).toBe(1);
    expect(counts.github).toBe(1);
  });
}

test("transient errors back off across version changes and respect Retry-After", async ({ page }) => {
  const { state, counts } = await fixture(page);
  let attempts = 0;
  await page.route("**/api/dashboard/stats", (route) => {
    attempts++;
    if (attempts <= 2) return route.fulfill({ status: 503, json: {} });
    if (attempts === 3) return route.fulfill({ status: 429, headers: { "Retry-After": "330" }, json: {} });
    return route.fallback();
  });
  await page.goto("/dashboard");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  for (let i = 1; i <= 9; i++) {
    state.versions.dashboard++;
    state.versions["activity-feed"]++;
    await advanceMinute(page);
    await expect.poll(() => counts.activity).toBe(i + 1);
    await expect.poll(() => attempts).toBe(i < 3 ? 2 : i < 9 ? 3 : 4);
  }
  await expect(page.getByText("101", { exact: true })).toBeVisible();
});

test("a rejected heartbeat waits for Retry-After while version checks continue", async ({ page }) => {
  const { counts } = await fixture(page);
  await page.route("**/api/dashboard/presence", (route) => route.fulfill({ status: 429, headers: { "Retry-After": "90" }, json: {} }), {
    times: 1,
  });
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  await advanceMinute(page);
  await expect.poll(() => counts.versions).toBe(2);
  expect(counts.presence).toBe(0);
  await advanceMinute(page);
  await expect.poll(() => counts.presence).toBe(1);
});

test("a quiet failure keeps the last answer and retries an unchanged version", async ({ page }) => {
  const { state, counts } = await fixture(page);
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.failStats = true;
  state.versions.dashboard++;
  const failed = page.waitForResponse((r) => r.url().endsWith("/api/dashboard/stats") && r.status() === 503);
  await advanceMinute(page);
  await failed;
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.failStats = false;
  state.value = "recovered";
  await advanceMinute(page);
  await expect(page.getByText("recovered", { exact: true })).toBeVisible();
  expect(counts.activity).toBe(1);
});

test("the production versions route supports a dashboard without Redis", async ({ page }) => {
  const { state, counts } = await fixture(page);
  await page.route("**/api/dashboard/versions", (route) => route.continue());
  const baseline = page.waitForResponse((r) => r.url().endsWith("/api/dashboard/versions"));
  await page.goto("/dashboard");
  const response = await baseline;
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(await response.json()).toEqual({ versions: {} });
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.value = "stored later";
  await advanceMinute(page);
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  expect(counts.stats).toBe(1);
  await page.clock.fastForward(4 * minute);
  await expect(page.getByText("stored later", { exact: true })).toBeVisible();
  expect(counts.stats).toBe(2);
});

test("a missing dashboard counter bounds calendar reads while other counters still work", async ({ page }) => {
  const { state, counts } = await fixture(page, true);
  delete state.versions.dashboard;
  await page.goto("/dashboard");
  await expect.poll(() => counts.leetcode).toBe(1);
  for (let i = 1; i <= 10; i++) {
    state.versions["activity-feed"]++;
    await advanceMinute(page);
    await expect.poll(() => counts.activity).toBe(i + 1);
    await expect.poll(() => counts.stats).toBe(1 + Math.floor(i / 5));
    await expect.poll(() => counts.leetcode).toBe(i === 10 ? 2 : 1);
  }
});

test("the first-sync timer cannot bypass a permanent failure", async ({ page }) => {
  const { state, counts } = await fixture(page);
  state.synced = false;
  await page.goto("/dashboard");
  await expect(page.getByText("Syncing your GitHub history.")).toBeVisible();
  let rejected = 0;
  await page.route("**/api/dashboard/stats", (route) => {
    rejected++;
    return route.fulfill({ status: 403, json: {} });
  });
  await page.clock.fastForward(4000);
  await expect.poll(() => rejected).toBe(1);
  await expect(page.getByText("Activity 2", { exact: true })).toBeVisible();
  await page.clock.fastForward(4000);
  await expect.poll(() => counts.activity).toBe(3);
  expect(rejected).toBe(1);
});

test("first-sync retries pause while hidden and stop when stats arrive", async ({ page }) => {
  const { state, counts } = await fixture(page);
  state.synced = false;
  await page.goto("/dashboard");
  await expect(page.getByText("Syncing your GitHub history.")).toBeVisible();
  await page.clock.fastForward(4000);
  await expect.poll(() => counts.stats).toBe(2);
  await expect(page.getByText("Activity 2", { exact: true })).toBeVisible();
  await visibility(page, "hidden");
  await page.clock.fastForward(20_000);
  expect(counts.stats).toBe(2);
  state.synced = true;
  await visibility(page, "visible");
  await page.clock.fastForward(4000);
  await expect(page.getByText("Syncing your GitHub history.")).toHaveCount(0);
  const settled = counts.stats;
  await page.clock.fastForward(12_000);
  expect(counts.stats).toBe(settled);
});

test("a browser on numeric loopback can renew presence with its real origin", async ({ page }) => {
  await fixture(page);
  await page.route("**/api/dashboard/presence", (route) => route.continue());
  const posted = page.waitForResponse((response) => response.url().endsWith("/api/dashboard/presence"));
  await page.goto("/dashboard");
  const response = await posted;
  expect(response.request().headers().origin).toBe(new URL(page.url()).origin);
  expect(response.status()).toBe(200);
});

test("a named browser host can post to a server bound to loopback", async ({ page, context, baseURL }) => {
  const site = new URL(baseURL!);
  site.hostname = "club-audit.localhost";
  await signIn(context, "named-host");
  const [session] = await context.cookies(baseURL);
  await context.addCookies([{ name: session.name, value: session.value, url: site.origin, httpOnly: true }]);
  await page.goto(new URL("/api/auth/session", site).href);
  const status = await page.evaluate(async () => (await fetch("/api/dashboard/presence", { method: "POST" })).status);
  expect(status).toBe(200);
});

test("presence requires a session and is rate limited per member", async ({ context }) => {
  expect((await context.request.post("/api/dashboard/presence")).status()).toBe(401);
  expect((await context.request.get("/api/dashboard/versions")).status()).toBe(401);
  await signIn(context, "presence-test");
  expect((await context.request.post("/api/dashboard/presence", { headers: { Origin: "https://other.example" } })).status()).toBe(403);
  for (const origin of ["http://localhost:43133", "http://127.0.0.1:43134", "https://127.0.0.1:43133"]) {
    expect((await context.request.post("/api/dashboard/presence", { headers: { Origin: origin } })).status()).toBe(403);
  }
  for (let i = 0; i < 6; i++) expect((await context.request.post("/api/dashboard/presence")).status()).toBe(200);
  expect((await context.request.post("/api/dashboard/presence")).status()).toBe(429);
});

test("account switching starts a new baseline and sign-out stops the loop", async ({ page, context }) => {
  const { state, counts } = await fixture(page);
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  await signIn(context, "second");
  Object.assign(state.user, { id: "second", name: "Second Member", githubUsername: "second" });
  state.value = "second account";
  const sessionChanged = () =>
    page.evaluate(() =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "nextauth.message",
          newValue: JSON.stringify({ event: "session", data: { trigger: "getSession" } }),
        }),
      ),
    );
  await sessionChanged();
  await expect(page.getByText("second account", { exact: true })).toBeVisible();
  await expect(page.getByText("101", { exact: true })).toHaveCount(0);
  expect(counts.versions).toBe(2);
  await context.clearCookies();
  state.signedIn = false;
  await sessionChanged();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText("second account", { exact: true })).toHaveCount(0);
  await page.clock.fastForward(2 * minute);
  expect(counts.versions).toBe(2);
});

test("a reauth response navigates to the existing sign-in flow", async ({ page, context }) => {
  const { counts } = await fixture(page);
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  await context.clearCookies();
  await page.route("**/api/dashboard/versions", (route) => route.fulfill({ status: 401, json: { code: "reauth" } }));
  await advanceMinute(page);
  await expect(page).toHaveURL(/\/login\?reauth=1/);
  expect(counts.stats).toBe(1);
});

function workshop() {
  return {
    id: "test-event",
    title: "Workshop",
    tags: [],
    description: "Club workshop",
    date: "2099-01-01",
    location: "USAR",
    maxAttendees: 10,
    currentAttendees: 3,
    type: "workshop",
    status: "upcoming",
    approvalStatus: "approved",
    creator: { name: "Club" },
    isMine: false,
    isRegistered: false,
  };
}

test("leaving Events lets an in-flight registration finish once", async ({ page }) => {
  await fixture(page);
  const release = Promise.withResolvers<void>();
  const url = "**/api/dashboard/events/test-event/register";
  let writes = 0;
  await page.route("**/api/dashboard/events?*", (route) => route.fulfill({ json: { events: [workshop()] } }));
  await page.route(url, async (route) => {
    writes++;
    await release.promise;
    await route.fulfill({ json: { success: true } });
  });
  await page.goto("/dashboard/events");
  const started = page.waitForRequest(url);
  await page.getByRole("button", { name: "Register now" }).click();
  const request = await started;
  try {
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.getByText("101", { exact: true })).toBeVisible();
  } finally {
    release.resolve();
  }
  expect((await request.response())?.status()).toBe(200);
  expect(writes).toBe(1);
});

test("a polling response cannot undo an optimistic registration", async ({ page }) => {
  const { state } = await fixture(page);
  const event = workshop();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/api/dashboard/events?*", (route) =>
    route.fulfill({ headers: { "X-Dashboard-Version": String(state.versions.events) }, json: { events: [event] } }),
  );
  await page.route("**/api/dashboard/events/test-event/register", async (route) => {
    await pending;
    return route.fulfill({ status: 409, json: { error: "Event is full" } });
  });
  await page.goto("/dashboard/events");
  const register = page.getByRole("button", { name: "Register now" });
  const requested = page.waitForRequest("**/api/dashboard/events/test-event/register");
  await register.click();
  const registered = page.getByRole("button", { name: "You're registered" });
  await expect(registered).toBeVisible();
  try {
    expect((await requested).headers()["x-dashboard-viewer"]).toBe("member");
    event.title = "Workshop with a new title";
    state.versions.events++;
    await advanceMinute(page);
    await expect(page.getByText(event.title, { exact: true })).toBeVisible();
    await expect(registered).toBeVisible();
    await expect(page.getByText(/^4 of 10 going/)).toBeVisible();
  } finally {
    finish();
  }
  await expect(register).toBeEnabled();
});

test("hiding during a version read preserves the baseline on resume", async ({ page }) => {
  const { state, counts } = await fixture(page);
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  await expect.poll(() => counts.activity).toBe(1);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/dashboard/versions",
    async (route) => {
      await pending;
      await route.fulfill({ json: { versions: {} } });
    },
    { times: 1 },
  );
  const started = page.waitForRequest("**/api/dashboard/versions");
  await advanceMinute(page);
  await started;
  await visibility(page, "hidden");
  release();
  await page.clock.fastForward(2 * minute);
  state.value = "after resume";
  state.versions.dashboard++;
  await visibility(page, "visible");
  await expect(page.getByText("after resume", { exact: true })).toBeVisible();
  expect(counts.activity).toBe(1);
  expect(counts.stats).toBe(2);
});

test("the first-sync retry budget survives a tab switch", async ({ page }) => {
  const { state, counts } = await fixture(page);
  state.synced = false;
  await page.goto("/dashboard");
  await expect(page.getByText("Syncing your GitHub history.")).toBeVisible();
  await expect(page.getByText("Activity 1", { exact: true })).toBeVisible();
  for (let attempt = 1; attempt <= 15; attempt++) {
    if (attempt === 8) {
      await visibility(page, "hidden");
      await advanceMinute(page);
      await visibility(page, "visible");
      await expect.poll(() => counts.versions).toBe(2);
    }
    // Both responses must settle before the next tick. In-flight requests are deliberately skipped.
    state.value = String(200 + attempt);
    await page.clock.fastForward(4000);
    await expect(page.getByText(state.value, { exact: true })).toBeVisible();
    await expect(page.getByText(`Activity ${1 + attempt}`, { exact: true })).toBeVisible();
  }
  await page.clock.fastForward(12_000);
  expect(counts.stats).toBe(16);
  expect(counts.activity).toBe(16);
});

test("a dashboard read or heartbeat from a different mounted account is rejected before loading data", async ({ context }) => {
  await signIn(context, "current-member");
  const headers = { "X-Dashboard-Viewer": "previous-member" };
  for (const path of ["/api/dashboard/stats", "/api/dashboard/events", "/api/dashboard/versions"]) {
    const response = await context.request.get(path, { headers });
    expect(response.status()).toBe(409);
    expect((await response.json()).code).toBe("account_changed");
  }
  expect((await context.request.post("/api/dashboard/presence", { headers })).status()).toBe(409);
  await context.clearCookies();
  expect((await context.request.get("/api/dashboard/events", { headers })).status()).toBe(401);
});

test("a settings write from an old screen reconciles the account without replaying the write", async ({ page, context }) => {
  const { state } = await fixture(page);
  let writes = 0;
  await page.route("**/api/leetcode/link", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { username: state.user.id === "member" ? "linked-member" : null } });
    writes++;
    return route.continue();
  });
  await page.goto("/dashboard/settings");
  const unlink = page.getByRole("button", { name: "Unlink LeetCode" });
  await expect(unlink).toBeVisible();
  await signIn(context, "second");
  Object.assign(state.user, { id: "second", name: "Second Member", githubUsername: "second" });
  const pending = page.waitForResponse((r) => r.url().endsWith("/api/leetcode/link") && r.request().method() === "DELETE");
  await unlink.click();
  const response = await pending;
  expect(response.request().headers()["x-dashboard-viewer"]).toBe("member");
  expect(response.status()).toBe(409);
  await expect(page.getByRole("textbox", { name: "LeetCode username" })).toBeVisible();
  expect(writes).toBe(1);
});

test("a changed session cookie reconciles the account even when the tab missed the sign-in event", async ({ page, context }) => {
  const { state } = await fixture(page);
  await page.route("**/api/dashboard/versions", (route) => route.continue());
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  await signIn(context, "second");
  Object.assign(state.user, { id: "second", name: "Second Member", githubUsername: "second" });
  state.value = "second account";
  await advanceMinute(page);
  await expect(page.getByText("second account", { exact: true })).toBeVisible();
  await expect(page.getByText("Second Member", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("First Member", { exact: true })).toHaveCount(0);
});

test("a failed versions request does not fan out into every healthy widget", async ({ page }) => {
  const { state, counts } = await fixture(page, true);
  await page.goto("/dashboard");
  await expect.poll(() => counts.leetcode).toBe(1);
  await page.route("**/api/dashboard/versions", (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const failed = page.waitForResponse((r) => r.url().endsWith("/versions") && r.status() === 503);
  await advanceMinute(page);
  await failed;
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.value = "updated after recovery";
  state.versions.dashboard++;
  await advanceMinute(page);
  await expect(page.getByText("updated after recovery", { exact: true })).toBeVisible();
  expect(counts.activity).toBe(1);
  expect(counts.stats).toBe(2);
});

test("a failed widget retries during a versions outage without refreshing healthy widgets with missing counters", async ({ page }) => {
  const { state, counts } = await fixture(page);
  delete state.versions["activity-feed"];
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.failStats = true;
  state.versions.dashboard++;
  const failedStats = page.waitForResponse((r) => r.url().endsWith("/stats") && r.status() === 503);
  await advanceMinute(page);
  await failedStats;
  await expect.poll(() => counts.activity).toBe(1);

  state.failStats = false;
  state.value = "stats recovered";
  await page.route("**/api/dashboard/versions", (route) => route.fulfill({ status: 503, json: {} }));
  await advanceMinute(page);
  await expect(page.getByText("stats recovered", { exact: true })).toBeVisible();
  expect(counts.stats).toBe(3);
  expect(counts.activity).toBe(1);
  const failedCheck = page.waitForResponse((r) => r.url().endsWith("/versions") && r.status() === 503);
  await advanceMinute(page);
  await failedCheck;
  expect(counts.stats).toBe(3);
  expect(counts.activity).toBe(1);
});

test("polling loads and refreshes without AbortSignal.any", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined }));
  const { state, counts } = await fixture(page);
  await page.goto("/dashboard");
  await expect(page.getByText("101", { exact: true })).toBeVisible();
  state.value = "next version";
  state.versions.dashboard++;
  await advanceMinute(page);
  await expect(page.getByText("next version", { exact: true })).toBeVisible();
  expect(counts.activity).toBe(1);
});
