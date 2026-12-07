"use client";

import { createContext, useContext } from "react";

export interface AuthUser {
  id: string;
  email?: string | null;
  name?: string | null;
  role: string;
  githubUsername?: string;
  leetcodeUsername?: string;
  image?: string | null;
}

/** The id of the shared sign in service among the providers the server offers (see server/auth/oidc.ts). */
export const SHARED_SIGN_IN = "fossclub";
export const SIGNED_IN_COOKIE = "ufc_logged_in";

export interface LoginOptions {
  /** Go straight to GitHub, even if the shared sign in is on. This is the second, quiet step of a shared sign in. */
  github?: boolean;
  /** The GitHub username to suggest to GitHub, so the second step is for the same person as the first. */
  hint?: string;
}

export interface AuthContextValue {
  user: AuthUser | null;
  loginWithGitHub: (options?: LoginOptions) => Promise<void>;
  logout: () => Promise<void>;
  /** Re-reads the signed in member from the server, for after something on their profile changed. */
  refresh: () => Promise<void>;
  loading: boolean;
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function useAuth() {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }

  return context;
}
