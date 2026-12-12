"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import { handleDashboardSession, retryAfter, useDashboardPolling } from "./dashboard-polling";
import type { CacheNamespace } from "@/server/cache/cache";

const MINUTE = 60_000;

type Settled<T> = {
  key: string;
  quiet: number;
  data: T | null;
  error: string | null;
  version?: number;
  started: number;
  received?: number;
  failures: number;
  retryAt: number;
};

function nextRetry(status: number, failures: number, started: number, serverDelay: number) {
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return Infinity;
  const delay = Math.min(15, 2 ** (failures - 1)) * MINUTE;
  // Allow a second of jitter between the version check and the widget request it triggers.
  return Math.max(started + delay - 1000, serverDelay);
}

interface Options {
  namespace?: CacheNamespace;
  fallbackMs?: number;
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
      const scope = lifetime.current?.signal;
      if (!viewerId || !scope) throw new Error("Dashboard account unavailable");
      scope.throwIfAborted();
      // Navigation can discard a read. A submitted write must be allowed to finish.
      const read = /^(GET|HEAD)$/i.test(options.method ?? "GET");
      const signal = options.signal ?? (read ? scope : undefined);
      const headers = new Headers(options.headers);
      headers.set("X-Dashboard-Viewer", viewerId);
      const response = await fetch(url, { ...options, headers, signal });
      if (!scope.aborted) await handleDashboardSession(response, signal ?? scope);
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
  { namespace, fallbackMs = 5 * MINUTE, timeoutMs = 20_000, errorMessage = "Something went wrong. Please try again." }: Options = {},
) {
  const { active, snapshot } = useDashboardPolling();
  const request = useDashboardRequest();
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [nonce, setNonce] = useState(0); // reload(): part of the key, so the loader shows
  const [quiet, setQuiet] = useState(0); // refresh(): not part of the key, so it doesn't

  const key = url === null ? "" : `${url}#${nonce}`;

  const current = settled?.key === key ? settled : null;
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const refresh = useCallback(() => setQuiet((n) => n + 1), []);
  const latestSnapshot = useEffectEvent(() => snapshot);
  const sampled = useRef<typeof snapshot>(undefined);

  useEffect(() => {
    if (url === null) return;
    const started = Date.now();
    sampled.current = latestSnapshot();
    const hint = namespace ? sampled.current?.versions[namespace] : undefined;
    const controller = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    async function load(path: string) {
      let response: Response | undefined;
      try {
        response = await request(path, {
          signal: controller.signal,
          headers: hint === undefined ? undefined : { "X-Dashboard-Version": String(hint) },
        });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        const data = (await response.json()) as T;
        const header = response.headers.get("X-Dashboard-Version");
        const version = header === null ? undefined : Number(header);
        if (!controller.signal.aborted) {
          setSettled({ key, quiet, started, received: Date.now(), data, error: null, version, failures: 0, retryAt: 0 });
        }
      } catch (err) {
        if (controller.signal.aborted && !timedOut) return;
        console.error(`Error fetching ${path}:`, err);
        const message = timedOut ? "That took too long. Please try again." : errorMessage;
        const status = response?.status ?? 0;
        const serverDelay = retryAfter(response);
        setSettled((prev) => {
          const previous = prev?.key === key ? prev : null;
          const failures = (previous?.failures ?? 0) + 1;
          const data = previous?.data ?? null;
          return {
            key,
            quiet,
            started,
            data,
            error: data === null ? message : null,
            failures,
            retryAt: nextRetry(status, failures, started, serverDelay),
          };
        });
      } finally {
        window.clearTimeout(timer);
      }
    }
    void load(url);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, key, quiet, timeoutMs, errorMessage, request, namespace]);

  useEffect(() => {
    // Never interrupt the initial load or an in-flight refresh. Compare the version returned with the data when it arrives.
    if (!active || !namespace || !snapshot || snapshot === sampled.current || !current || current.quiet !== quiet) return;
    const { checkedAt, versions } = snapshot;
    const version = versions[namespace];
    if (current.failures) {
      if (checkedAt < current.retryAt) return;
    } else if (version === undefined || current.version === undefined) {
      if (checkedAt - current.started < fallbackMs - 1000) return;
    } else {
      // A lower counter seen during the read can be an older sample. A later one means the counter reset.
      if (version === current.version || (version < current.version && checkedAt <= (current.received ?? current.started))) return;
    }
    // Let navigation or a manual refresh in this turn cancel the queued background read.
    const timer = window.setTimeout(refresh, 0);
    return () => window.clearTimeout(timer);
  }, [active, namespace, snapshot, current, quiet, fallbackMs, refresh]);

  // While a quiet refresh is in flight we keep showing the last answer for this key.
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: url !== null && current === null,
    reload,
    refresh,
    canPoll: !current?.failures && current?.quiet === quiet,
  };
}
