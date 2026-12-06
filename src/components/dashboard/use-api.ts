"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { handleDashboardSession, useDashboardPolling } from "./dashboard-polling";
import type { CacheNamespace } from "@/server/cache/cache";

type Settled<T> = { key: string; data: T | null; error: string | null };

interface Options {
  namespace?: CacheNamespace;
  timeoutMs?: number;
  errorMessage?: string;
}

/** Bind each dashboard action to the account on screen, including writes between two background checks. */
export function useDashboardRequest() {
  const { viewerId } = useDashboardPolling();
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, [viewerId]);

  return useCallback(
    async (url: string, options: RequestInit = {}) => {
      const signal = options.signal ?? lifetime.current?.signal;
      if (!viewerId || !signal) throw new Error("Dashboard account unavailable");
      signal.throwIfAborted();
      const headers = new Headers(options.headers);
      headers.set("X-Dashboard-Viewer", viewerId);
      const response = await fetch(url, { ...options, headers, signal });
      await handleDashboardSession(response, signal);
      return response;
    },
    [viewerId],
  );
}

/**
 * Loads JSON from `url` (pass `null` to stay idle) and keeps the page's state honest:
 *  - `loading` is *derived* ("the answer on screen is for a different request"), so no state is set while an effect starts,
 *  - changing the url cancels the old request,
 *  - `refresh()` re-fetches quietly and keeps showing the old data, `reload()` re-fetches and shows the loader again.
 * `data` is the last successful answer for the current url, and `null` while loading or after a failure.
 */
export function useApi<T>(
  url: string | null,
  { namespace, timeoutMs = 20_000, errorMessage = "Something went wrong. Please try again." }: Options = {},
) {
  const { snapshot } = useDashboardPolling();
  const request = useDashboardRequest();
  // Read the baseline before loading versioned data. A write racing that load is then visible on the next check.
  const ready = !namespace || !!snapshot;
  const revision = namespace && snapshot ? (snapshot.versions[namespace] ?? `unavailable:${snapshot.lastSuccessfulCheck}`) : undefined;
  const failed = useRef(false);
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [nonce, setNonce] = useState(0); // reload(): part of the key, so the loader shows
  const [quiet, setQuiet] = useState(0); // refresh(): not part of the key, so it doesn't

  const key = url === null ? "" : `${url}#${nonce}`;

  useEffect(() => {
    if (url === null || !ready) return;
    failed.current = false;
    const controller = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    request(url, {
      signal: controller.signal,
      headers: typeof revision === "number" ? { "X-Dashboard-Version": String(revision) } : undefined,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        return res.json() as Promise<T>;
      })
      .then((data) => {
        if (!controller.signal.aborted) setSettled({ key, data, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted && !timedOut) return; // we aborted it ourselves (a newer request took over): nothing to report
        failed.current = true;
        console.error(`Error fetching ${url}:`, err);
        const message = timedOut ? "That took too long. Please try again." : errorMessage;
        // A background refresh that fails shouldn't wipe a list that's already on screen.
        setSettled((prev) => (prev && prev.key === key && prev.data ? prev : { key, data: null, error: message }));
      })
      .finally(() => window.clearTimeout(timer));

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, key, quiet, timeoutMs, errorMessage, ready, revision, request]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const refresh = useCallback(() => setQuiet((n) => n + 1), []);

  // A failed quiet read keeps its last good value. Retry on the next sample even if the version then stays the same.
  useEffect(() => {
    if (namespace && failed.current) refresh();
  }, [namespace, snapshot, refresh]);

  const current = settled && settled.key === key ? settled : null;
  // While a quiet refresh is in flight we keep showing the last answer for this key.
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: url !== null && current === null,
    reload,
    refresh,
  };
}
