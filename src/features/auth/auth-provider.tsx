"use client";

import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AuthContext, SIGNED_IN_COOKIE, type AuthContextValue, type LoginOptions } from "./auth-context";

export { useAuth, type AuthUser, type LoginOptions } from "./auth-context";

const hasSignedInHint = () =>
  typeof document !== "undefined" && document.cookie.split("; ").some((entry) => entry === `${SIGNED_IN_COOKIE}=1`);

const sessionRequiredRoute = (pathname: string | null) => pathname === "/login" || Boolean(pathname?.startsWith("/dashboard"));

export function AuthProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const routeRequiresSession = sessionRequiredRoute(pathname);
  const [Bridge, setBridge] = useState<ComponentType<{ children: ReactNode }> | null>(null);

  useEffect(() => {
    if (Bridge) return;
    if (!routeRequiresSession && !hasSignedInHint()) return;
    let cancelled = false;
    void import("./session-bridge").then((mod) => {
      if (!cancelled) setBridge(() => mod.SessionBridge);
    });
    return () => {
      cancelled = true;
    };
  }, [Bridge, routeRequiresSession]);

  const fallbackValue = useMemo<AuthContextValue>(
    () => ({
      user: null,
      loading: routeRequiresSession,
      loginWithGitHub: async (options?: LoginOptions) => {
        const mod = await import("./session-bridge");
        return mod.loginWithNextAuth(options);
      },
      logout: async () => {
        const mod = await import("./session-bridge");
        mod.setSignedInCookie(false);
        const { signOut } = await import("next-auth/react");
        await signOut({ redirect: false });
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/api/auth/oidc-logout");
      },
      refresh: async () => {},
    }),
    [routeRequiresSession],
  );

  if (Bridge) {
    return <Bridge>{children}</Bridge>;
  }

  return <AuthContext.Provider value={fallbackValue}>{children}</AuthContext.Provider>;
}
