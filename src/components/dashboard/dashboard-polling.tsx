"use client";

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { CacheNamespace } from "@/server/cache/cache";

const INTERVAL_MS = 60_000;
const RESUME_COOLDOWN_MS = 5_000;
type Versions = Partial<Record<CacheNamespace, number>>;
type Snapshot = { versions: Versions; checkedAt: number };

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

/** The API uses delay seconds. Also accept HTTP dates from a proxy. */
export function retryAfter(response: Response | undefined) {
  const value = response?.headers.get("Retry-After")?.trim();
  if (!value) return 0;
  return /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value) || 0;
}

async function checkVersions(viewerId: string, signal: AbortSignal): Promise<Versions> {
  const response = await fetch("/api/dashboard/versions", { cache: "no-store", signal, headers: { "X-Dashboard-Viewer": viewerId } });
  await handleDashboardSession(response, signal);
  const body = response.ok ? await response.json() : null;
  return body?.versions && typeof body.versions === "object" && !Array.isArray(body.versions) ? body.versions : {};
}

// The layout keys this provider by viewer, so a different account always starts with fresh timers and versions.
export function DashboardPolling({ viewerId, children }: { viewerId: string; children: ReactNode }) {
  const active = useSyncExternalStore(subscribe, isActive, serverActive);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const lastCheck = useRef(0);
  const presenceDue = useRef(0);

  useEffect(() => {
    if (!active) return;
    let timer: number;
    let deadline: number;
    let controller: AbortController;
    let stopped = false;

    function tick() {
      if (!isActive()) return;
      const checkedAt = Date.now();
      lastCheck.current = checkedAt;
      controller = new AbortController();
      const { signal } = controller;
      deadline = window.setTimeout(() => controller.abort(), 8000);
      timer = window.setTimeout(tick, INTERVAL_MS);

      // A failed check still lets failed widgets retry on their own schedule.
      void checkVersions(viewerId, signal)
        .catch(() => ({}))
        .then((versions) => {
          if (!stopped) setSnapshot({ versions, checkedAt });
        });
      if (checkedAt < presenceDue.current) return;
      void fetch("/api/dashboard/presence", { method: "POST", signal, headers: { "X-Dashboard-Viewer": viewerId } })
        .then(async (response) => {
          await handleDashboardSession(response, signal);
          if (!stopped) presenceDue.current = response.ok ? checkedAt + INTERVAL_MS : retryAfter(response);
        })
        .catch(() => {
          // A failed or interrupted heartbeat is still due on the next check.
        });
    }

    // A burst of focus/reconnect events gets one trailing check, even if the previous read was interrupted.
    const delay = lastCheck.current + RESUME_COOLDOWN_MS - Date.now();
    if (delay > 0) timer = window.setTimeout(tick, delay);
    else tick();
    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(deadline);
      window.clearTimeout(timer);
    };
  }, [viewerId, active]);

  return <Context.Provider value={{ active, viewerId, snapshot }}>{children}</Context.Provider>;
}
