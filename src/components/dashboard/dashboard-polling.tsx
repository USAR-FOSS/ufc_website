"use client";

import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import useSWR, { SWRConfig } from "swr";
import type { CacheNamespace } from "@/server/cache/cache";

const INTERVAL_MS = 60_000;
type Versions = Partial<Record<CacheNamespace, number>>;
type Snapshot = { versions: Versions; checkNumber: number; lastSuccessfulCheck: number };

function subscribe(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

const isActive = () => document.visibilityState === "visible" && navigator.onLine;
const serverActive = () => false;
const Context = createContext<{ active: boolean; viewerId?: string; snapshot?: Snapshot }>({ active: false });
export const useDashboardPolling = () => useContext(Context);

export async function handleDashboardSession(response: Response, signal: AbortSignal) {
  if (response.status !== 401 && response.status !== 409) return;
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  signal.throwIfAborted();
  if (response.status === 401) {
    window.location.assign(body?.code === "reauth" ? "/login?reauth=1" : "/login");
    throw new Error("Dashboard session expired");
  }
  if (body?.code === "account_changed") {
    window.location.reload();
    throw new Error("Dashboard account changed");
  }
}

// A tick owns both requests. Hiding the tab or reaching the deadline cancels either response body still in flight.
function requestSignal(lifetime: AbortSignal) {
  const request = new AbortController();
  function stop() {
    request.abort();
    window.clearTimeout(timer);
    lifetime.removeEventListener("abort", stop);
  }
  const timer = window.setTimeout(stop, 8_000);
  lifetime.addEventListener("abort", stop, { once: true });
  return request.signal;
}

async function checkVersions(viewerId: string, lifetime: AbortSignal, signal: AbortSignal, previous?: Snapshot): Promise<Snapshot> {
  const response = await fetch("/api/dashboard/versions", {
    cache: "no-store",
    signal,
    headers: { "X-Dashboard-Viewer": viewerId },
  }).catch(() => null);
  if (response) await handleDashboardSession(response, lifetime);
  const body = response?.ok ? await response.json().catch(() => null) : null;
  lifetime.throwIfAborted();
  const checkNumber = (previous?.checkNumber ?? 0) + 1;
  if (!body?.versions || typeof body.versions !== "object" || Array.isArray(body.versions)) {
    // A failed check says nothing about which healthy widgets changed. Allow an initial load even during an outage.
    return { versions: previous?.versions ?? {}, checkNumber, lastSuccessfulCheck: previous?.lastSuccessfulCheck ?? 0 };
  }
  return { versions: body.versions, checkNumber, lastSuccessfulCheck: checkNumber };
}

type PollingProps = { viewerId: string; children: ReactNode };
function Polling({ viewerId, children }: PollingProps) {
  const active = useSyncExternalStore(subscribe, isActive, serverActive);
  const lastPresence = useRef(-Infinity);
  const lifetime = useRef<AbortController | null>(null);
  const lastSnapshot = useRef<Snapshot | undefined>(undefined);
  const { data: snapshot, mutate } = useSWR(
    "/api/dashboard/versions",
    async () => {
      lifetime.current?.abort();
      const controller = new AbortController();
      lifetime.current = controller;
      const signal = requestSignal(controller.signal);
      const now = performance.now();
      if (now - lastPresence.current >= INTERVAL_MS - 1000) {
        lastPresence.current = now;
        void fetch("/api/dashboard/presence", { method: "POST", signal, headers: { "X-Dashboard-Viewer": viewerId } }).catch(() => {
          if (lastPresence.current === now) lastPresence.current = -Infinity;
        });
      }
      const next = await checkVersions(viewerId, controller.signal, signal, lastSnapshot.current);
      lastSnapshot.current = next;
      return next;
    },
    {
      refreshInterval: active ? INTERVAL_MS : 0,
      isPaused: () => !active || !isActive(),
      revalidateOnMount: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    },
  );

  useEffect(() => {
    if (!active) return;
    void mutate();
    return () => lifetime.current?.abort();
  }, [active, mutate]);

  return <Context.Provider value={{ active, viewerId, snapshot }}>{children}</Context.Provider>;
}

// A fresh cache per signed-in dashboard mount keeps snapshots and in-flight reads scoped to that member.
const scopedCache = { provider: () => new Map() };
export function DashboardPolling({ viewerId, children }: PollingProps) {
  return (
    <SWRConfig value={scopedCache}>
      <Polling viewerId={viewerId}>{children}</Polling>
    </SWRConfig>
  );
}
