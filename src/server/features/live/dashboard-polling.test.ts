import assert from "node:assert/strict";
import test from "node:test";

// The SDK clients below are local test doubles. No network or database is needed.
test("dashboard polling against the Redis REST interface", async (t) => {
  // This test file runs in its own Node test process. Configure clients before importing the cache.
  for (const key of Object.keys(process.env)) if (key.startsWith("UPSTASH_REDIS_")) delete process.env[key];
  process.env.UPSTASH_REDIS_REST_URL = "https://main.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fixture";
  process.env.UPSTASH_REDIS_CACHE_2_REST_URL = "https://second.invalid";
  process.env.UPSTASH_REDIS_CACHE_2_REST_TOKEN = "fixture";
  process.env.LIVE_POLL_IDLE_HOURS = "3";

  const keys = new Map<string, string>();
  const fields = new Map<string, string>();
  let remoteVersion = 0;
  let cacheMiss = false;
  let failCacheRead = false;
  let cacheWrites = 0;
  let afterScan: (() => void) | undefined;
  const encode = (value: string) => Buffer.from(value).toString("base64");
  // Model just the Redis REST commands used by the two endpoints. Redis clients may pipeline them.
  function execute([name, key, ...args]: string[]) {
    switch (name.toLowerCase()) {
      case "evalsha_ro":
        if (cacheMiss) return [Buffer.from(String(remoteVersion)).toString("base64"), null];
        // Upstash encodes string results in base64. This is the tuple from READ_SCRIPT.
        return [String(remoteVersion), JSON.stringify({ commits: remoteVersion })].map((value) => Buffer.from(value).toString("base64"));
      case "exists":
        return Number(keys.has(key));
      case "set":
        if (key.startsWith("cache:")) {
          cacheWrites++;
          return "OK";
        }
        assert.equal(key, "live:active");
        assert.equal(Number(args[args.length - 1]), 3 * 3600);
        keys.set(key, args[0]);
        return "OK";
      case "hset":
        fields.set(args[0], args[1]);
        return 1;
      case "hmget":
        return args.map((field) => (fields.has(field) ? Buffer.from(fields.get(field)!).toString("base64") : null));
      case "hgetall": {
        const snapshot = [...fields.entries()].flat().map(encode);
        afterScan?.();
        return snapshot;
      }
      case "hdel":
        return args.filter((field) => fields.delete(field)).length;
      case "mget":
        return [key, ...args].map(() => null);
      default:
        throw new Error(`Unexpected Redis command: ${name}`);
    }
  }
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const commands = JSON.parse(String(init.body));
    const reply = (command: string[]) =>
      String(url).startsWith("https://second.invalid") || (failCacheRead && command[0].toLowerCase() === "evalsha_ro")
        ? { error: "simulated cache outage" }
        : { result: execute(command) };
    return Response.json(Array.isArray(commands[0]) ? commands.map(reply) : reply(commands));
  });
  const { getCacheVersions, getOrSetCached } = await import("@/server/cache/cache");
  const { markWatching, siteIsIdle, touchSiteActive, PollState } = await import("./poll-state");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);

  await t.test("a versions read leaves an idle worker asleep, then presence wakes it", async () => {
    assert.equal(await siteIsIdle(), true);
    const errors = t.mock.method(console, "error", () => {});
    const versions = await getCacheVersions();
    assert.equal(errors.mock.calls.length, 1);
    errors.mock.restore();
    assert.equal(versions.leaderboard, 0);
    assert.equal(versions.members, undefined);
    assert.equal(await siteIsIdle(), true);
    assert.equal(fields.size, 0);
    await Promise.all([touchSiteActive(), markWatching("returning-member")]);
    assert.equal(await siteIsIdle(), false);
    assert.equal(fields.get("watching:returning-member"), `1|${now + 150_000}`);
  });
  await t.test("only a verified cache version goes in the response header, leaving the JSON unchanged", async () => {
    const { versionedJson } = await import("@/server/http/api");
    const { getCacheVersion } = await import("@/server/cache/cache");
    const version = await getCacheVersion("dashboard");
    const payload = { total: 12 };
    const response = versionedJson(payload, version);
    assert.equal(response.headers.get("X-Dashboard-Version"), "0");
    assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
    assert.deepEqual(await response.json(), payload);
    const errors = t.mock.method(console, "error", () => {});
    try {
      const unavailable = await getCacheVersion("members");
      assert.equal(unavailable, null);
      assert.equal(versionedJson(payload, unavailable).headers.has("X-Dashboard-Version"), false);
      assert.equal(errors.mock.calls.length, 1);
    } finally {
      errors.mock.restore();
    }
  });
  await t.test("a version seen on another instance bypasses a stale local cache hit", async () => {
    const load = () =>
      getOrSetCached("leaderboard", "same-list", 60, String(remoteVersion), () => {
        throw new Error("Expected a Redis cache hit");
      });
    assert.deepEqual(await load(), { value: { commits: 0 }, version: "0" });
    remoteVersion = 1;
    assert.deepEqual(await load(), { value: { commits: 1 }, version: "1" });
  });

  await t.test("different browser version hints share one loader for the same stored version", async () => {
    cacheMiss = true;
    let loads = 0;
    const load = async () => ({ count: ++loads });
    await Promise.all(Array.from({ length: 20 }, (_, hint) => getOrSetCached("leaderboard", "cold", 60, String(hint), load)));
    assert.equal(loads, 1);
  });

  await t.test("an old worker cannot delete a renewed viewer marker when it flushes", async () => {
    fields.set("watching:visitor", `1|${now - 1}`);
    const worker = new PollState();
    await worker.fetch(["watching"], ["visitor"]);
    assert.equal(worker.get("watching", "visitor"), null);
    await markWatching("visitor");
    await worker.flush();
    assert.equal(fields.get("watching:visitor"), `1|${now + 150_000}`);
  });
  await t.test("a newer stored generation never joins an older loader", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const old = getOrSetCached("leaderboard", "overlap", 60, String(remoteVersion), async () => {
      started.resolve();
      await release.promise;
      return "old";
    });
    await started.promise;
    remoteVersion++;
    try {
      assert.deepEqual(await getOrSetCached("leaderboard", "overlap", 60, String(remoteVersion), async () => "new"), {
        value: "new",
        version: String(remoteVersion),
      });
    } finally {
      release.resolve();
    }
    assert.deepEqual(await old, { value: "old", version: String(remoteVersion - 1) });
  });

  await t.test("a failed Redis lookup serves the data without writing to an unverified version", async () => {
    const before = cacheWrites;
    failCacheRead = true;
    const errors = t.mock.method(console, "error", () => {});
    try {
      assert.deepEqual(await getOrSetCached("leaderboard", "unverified", 60, undefined, async () => 12), { value: 12, version: null });
      assert.equal(cacheWrites, before);
      assert.equal(errors.mock.calls.length, 1);
    } finally {
      failCacheRead = false;
      errors.mock.restore();
    }
  });

  await t.test("sweeping removes only entries that are still expired when cleanup runs", async () => {
    fields.clear();
    fields.set("watching:left", `1|${now}`);
    fields.set("watching:back", `1|${now - 1}`);
    fields.set("watching:here", `1|${now + 1}`);
    afterScan = () => fields.set("watching:back", `1|${now + 150_000}`);
    try {
      assert.deepEqual(await PollState.sweep(), { notes: 3, removed: 1 });
      assert.deepEqual([...fields.keys()].sort(), ["watching:back", "watching:here"]);
    } finally {
      afterScan = undefined;
    }
  });
});
