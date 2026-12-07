"use client";

import { useEffect, type ReactNode } from "react";
import { SessionProvider, getProviders, signIn, signOut, useSession } from "next-auth/react";
import { AuthContext, SHARED_SIGN_IN, SIGNED_IN_COOKIE, type AuthContextValue, type LoginOptions } from "./auth-context";

export function setSignedInCookie(active: boolean) {
  document.cookie = active
    ? `${SIGNED_IN_COOKIE}=1; path=/; max-age=604800; samesite=lax`
    : `${SIGNED_IN_COOKIE}=; path=/; max-age=0; samesite=lax`;
}

export async function loginWithNextAuth(options?: LoginOptions) {
  // With the shared sign in switched on, the server lists it as a provider and people go through it first. Otherwise (or for the
  // second step) it is GitHub directly, as it always was.
  const shared = !options?.github && !!(await getProviders())?.[SHARED_SIGN_IN];
  if (shared) {
    await signIn(SHARED_SIGN_IN, { callbackUrl: "/dashboard" });
  } else {
    await signIn("github", { callbackUrl: "/dashboard" }, options?.hint ? { login: options.hint } : undefined);
  }
}

function AuthStateProvider({ children }: { children: ReactNode }) {
  const { data: session, status, update } = useSession();

  useEffect(() => {
    if (status === "authenticated" && session?.user) {
      setSignedInCookie(true);
    } else if (status === "unauthenticated") {
      setSignedInCookie(false);
    }
  }, [status, session?.user]);

  const user = session?.user
    ? {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        role: session.user.role,
        githubUsername: session.user.githubUsername,
        leetcodeUsername: session.user.leetcodeUsername,
        image: session.user.image,
      }
    : null;

  const value: AuthContextValue = {
    user,
    loginWithGitHub: loginWithNextAuth,
    logout: async () => {
      setSignedInCookie(false);
      // Clears this site's session, then asks the shared service to end its session too (it just goes home when that is switched off).
      await signOut({ redirect: false });
      // A full page load on purpose: that route is not a page, it redirects out to the shared service.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/api/auth/oidc-logout");
    },
    refresh: async () => {
      await update();
    },
    loading: status === "loading",
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function SessionBridge({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <AuthStateProvider>{children}</AuthStateProvider>
    </SessionProvider>
  );
}
