import "server-only";
import type { NextAuthOptions } from "next-auth";
import GitHubProvider from "next-auth/providers/github";
import { isAdminAccount } from "@/server/auth/roles";
import { authService } from "@/server/features/auth/auth.service";
import { OIDC_PROVIDER_ID, hasUsableGitHubConnection, oidcClaims, oidcProvider, oidcSettings } from "@/server/auth/oidc";
import { TOKEN_FIELDS } from "@/server/integrations/github-token";
import { prisma } from "@/server/db/prisma";
import { syncGitHubUser } from "@/server/features/github/github-sync.service";
import { enqueueGitHubSync } from "@/server/jobs/github-sync";
import { enqueueLeetCodeSync } from "@/server/jobs/leetcode-sync";

interface GitHubProfile {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

const asGitHubProfile = (profile: unknown): GitHubProfile | null => {
  if (!profile || typeof profile !== "object") {
    return null;
  }

  const candidate = profile as Partial<GitHubProfile>;

  return typeof candidate.id === "number" && typeof candidate.login === "string"
    ? {
        id: candidate.id,
        login: candidate.login,
        name: candidate.name ?? null,
        email: candidate.email ?? null,
        avatar_url: candidate.avatar_url ?? null,
      }
    : null;
};

/**
 * What GitHub sent with the access token besides the token itself: a refresh token, and when the access token runs out. GitHub gives this
 * app's tokens 8 hours, so the app renews them from the refresh token (see integrations/github-token.ts) instead of asking people to sign in again.
 */
const tokensOf = (account: { refresh_token?: string; expires_at?: number; expires_in?: number }) => ({
  refreshToken: account.refresh_token ?? null,
  expiresAt: account.expires_at ?? (account.expires_in ? Math.floor(Date.now() / 1000) + Number(account.expires_in) : null),
});

/** How long a first sign in will wait for the GitHub sync before letting the person in and finishing it in the background. */
const FIRST_SYNC_WAIT_MS = 7_000;
/** Delay fallback queued sync after a first-login timeout so it does not overlap with the in-flight inline sync. */
const TIMEOUT_SYNC_DELAY_SECONDS = 15;

type SyncOutcome = "done" | "timeout" | "failed";

/** Runs the sync now, but stops waiting after `ms`. Distinguishes completion from failure and timeout. */
const syncWithin = (userId: string, ms: number, runSync: (id: string) => Promise<unknown>) =>
  new Promise<SyncOutcome>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve("timeout");
      }
    }, ms);
    runSync(userId)
      .then(() => {
        if (!settled) {
          settled = true;
          resolve("done");
        }
      })
      .catch((error) => {
        console.error("The first GitHub sync failed:", error);
        if (!settled) {
          settled = true;
          resolve("failed");
        }
      })
      .finally(() => clearTimeout(timer));
  });

export interface ResolvedSignInUser {
  id: string;
  role: string;
  githubUsername: string | null;
  leetcodeUsername: string | null;
}

export interface AuthCallbacksDeps {
  oidcClaims: typeof oidcClaims;
  hasUsableGitHubConnection: typeof hasUsableGitHubConnection;
  findUserByGitHubIdForOidc: (githubId: string) => Promise<(Parameters<typeof hasUsableGitHubConnection>[0] & ResolvedSignInUser) | null>;
  findUserByGitHubIdForJwt: (githubId: string) => Promise<ResolvedSignInUser | null>;
  updateOidcLogin: (userId: string, role: "ADMIN" | "MAINTAINER") => Promise<unknown>;
  findLeetCodeUsername: (userId: string) => Promise<{ leetcodeUsername: string | null } | null>;
  upsertGitHubUser: typeof authService.upsertGitHubUser;
  syncGitHubUser: typeof syncGitHubUser;
  enqueueGitHubSync: typeof enqueueGitHubSync;
  enqueueLeetCodeSync: typeof enqueueLeetCodeSync;
  firstSyncWaitMs?: number;
  timeoutSyncDelaySeconds?: number;
}

const defaultCallbacksDeps: AuthCallbacksDeps = {
  oidcClaims,
  hasUsableGitHubConnection,
  findUserByGitHubIdForOidc: (githubId) =>
    prisma.user.findUnique({
      where: { githubId },
      select: { ...TOKEN_FIELDS, role: true, leetcodeUsername: true, githubUsername: true },
    }),
  findUserByGitHubIdForJwt: (githubId) =>
    prisma.user.findUnique({
      where: { githubId },
      select: { id: true, role: true, githubUsername: true, leetcodeUsername: true },
    }),
  updateOidcLogin: (userId, role) => prisma.user.update({ where: { id: userId }, data: { lastActive: new Date(), role } }),
  findLeetCodeUsername: (userId) => prisma.user.findUnique({ where: { id: userId }, select: { leetcodeUsername: true } }),
  upsertGitHubUser: (profile, accessToken, tokens) => authService.upsertGitHubUser(profile, accessToken, tokens),
  syncGitHubUser,
  enqueueGitHubSync,
  enqueueLeetCodeSync,
};

export function createAuthCallbacks(deps: AuthCallbacksDeps = defaultCallbacksDeps): NonNullable<NextAuthOptions["callbacks"]> {
  // NextAuth passes the exact same `account` object into `signIn` and `jwt` during an OAuth callback,
  // so caching the resolved user here avoids repeating DB writes/queries twice per sign-in.
  const resolvedByAccount = new WeakMap<object, ResolvedSignInUser>();
  const firstSyncWaitMs = deps.firstSyncWaitMs ?? FIRST_SYNC_WAIT_MS;
  const timeoutSyncDelaySeconds = deps.timeoutSyncDelaySeconds ?? TIMEOUT_SYNC_DELAY_SECONDS;

  const enqueueLeetCodeLogin = (userId: string) =>
    deps.enqueueLeetCodeSync(userId, "login").catch((error) => console.error("Unable to enqueue the LeetCode sync:", error));

  const enqueueGitHubLogin = (userId: string, delaySeconds = 0, label = "GitHub sync") =>
    deps.enqueueGitHubSync(userId, "login", delaySeconds).catch((error) => console.error(`Unable to enqueue the ${label}:`, error));

  return {
    async signIn({ account, profile }) {
      // Signed in through the shared service. If the member already has a working GitHub connection stored, that is all that is needed.
      // Otherwise they go through GitHub once more, which is what stores one (and creates the profile of someone brand new).
      if (account?.provider === OIDC_PROVIDER_ID) {
        const claims = deps.oidcClaims(profile);
        if (!claims) return false;
        const user = await deps.findUserByGitHubIdForOidc(claims.githubId);
        if (user && (await deps.hasUsableGitHubConnection(user))) {
          // The role is worked out from the admin list on every sign in, as the GitHub sign in does, so a newly named admin is one the
          // next time they sign in whichever way they do it.
          const role = isAdminAccount({ githubId: claims.githubId, githubUsername: user.githubUsername }) ? "ADMIN" : "MAINTAINER";
          resolvedByAccount.set(account, {
            id: user.id,
            role,
            githubUsername: user.githubUsername,
            leetcodeUsername: user.leetcodeUsername,
          });
          await Promise.all([
            deps.updateOidcLogin(user.id, role),
            enqueueGitHubLogin(user.id),
            ...(user.leetcodeUsername ? [enqueueLeetCodeLogin(user.id)] : []),
          ]);
          return true;
        }
        const hint = /^[A-Za-z0-9-]{1,39}$/.test(claims.login) ? `&hint=${claims.login}` : "";
        return `/login?step=github${hint}`;
      }

      const githubProfile = asGitHubProfile(profile);

      if (account?.provider !== "github" || !account.access_token || !githubProfile) {
        return false;
      }

      const user = await deps.upsertGitHubUser(githubProfile, account.access_token, tokensOf(account));
      resolvedByAccount.set(account, {
        id: user.id,
        role: user.role,
        githubUsername: user.githubUsername,
        leetcodeUsername: user.leetcodeUsername,
      });

      if (user.hasStoredStats) {
        await Promise.all([...(user.leetcodeUsername ? [enqueueLeetCodeLogin(user.id)] : []), enqueueGitHubLogin(user.id)]);
        return true;
      }

      // Someone signing in for the first time has no numbers yet, so we briefly wait for an inline sync.
      const [syncOutcome] = await Promise.all([
        syncWithin(user.id, firstSyncWaitMs, deps.syncGitHubUser),
        ...(user.leetcodeUsername ? [enqueueLeetCodeLogin(user.id)] : []),
      ]);

      if (syncOutcome === "timeout") {
        // Defer the fallback job so it does not overlap the in-flight inline sync.
        await enqueueGitHubLogin(user.id, timeoutSyncDelaySeconds, "initial GitHub sync");
      } else if (syncOutcome === "failed") {
        await enqueueGitHubLogin(user.id, 0, "initial GitHub sync");
      }

      return true;
    },
    async jwt({ token, account, profile, trigger }) {
      const cachedUser = account ? resolvedByAccount.get(account) : undefined;

      if (account?.provider === OIDC_PROVIDER_ID) {
        const claims = deps.oidcClaims(profile);
        const user = cachedUser ?? (claims ? await deps.findUserByGitHubIdForJwt(claims.githubId) : null);
        if (claims && user) {
          token.userId = user.id;
          token.role = user.role;
          token.githubUsername = user.githubUsername ?? claims.login;
          token.leetcodeUsername = user.leetcodeUsername ?? undefined;
        }
        return token;
      }

      const githubProfile = asGitHubProfile(profile);

      if (account?.provider === "github" && account.access_token && githubProfile) {
        const user = cachedUser ?? (await deps.upsertGitHubUser(githubProfile, account.access_token, tokensOf(account)));
        token.userId = user.id;
        token.role = user.role;
        token.githubUsername = user.githubUsername ?? githubProfile.login;
        token.leetcodeUsername = user.leetcodeUsername ?? undefined;
      }

      // The settings page asks for a refresh after someone links or unlinks LeetCode, so the new username shows without signing in again.
      if (trigger === "update" && typeof token.userId === "string") {
        const fresh = await deps.findLeetCodeUsername(token.userId);
        token.leetcodeUsername = fresh?.leetcodeUsername ?? undefined;
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user && typeof token.userId === "string") {
        session.user.id = token.userId;
        session.user.role = typeof token.role === "string" ? token.role.toLowerCase() : "member";
        session.user.githubUsername = typeof token.githubUsername === "string" ? token.githubUsername : undefined;
        session.user.leetcodeUsername = typeof token.leetcodeUsername === "string" ? token.leetcodeUsername : undefined;
      }

      return session;
    },
  };
}

const oidc = oidcSettings();

export const authOptions: NextAuthOptions = {
  providers: [
    GitHubProvider({
      clientId: process.env.GITHUB_ID ?? "",
      clientSecret: process.env.GITHUB_SECRET ?? "",
      authorization: {
        params: {
          // Only what a member's profile and numbers need. Organisation access (`read:org`) is deliberately not asked for: it makes GitHub
          // list the person's organisations and teams on the consent screen, and nothing the site shows depends on it.
          scope: "read:user user:email",
        },
      },
    }),
    // The shared sign in service. Only present when it is switched on (see server/auth/oidc.ts).
    ...(oidc ? [oidcProvider(oidc)] : []),
  ],
  // Seven days, not the default thirty: limits how long a session cookie remains valid.
  session: {
    strategy: "jwt",
    maxAge: 7 * 24 * 60 * 60,
  },
  jwt: { maxAge: 7 * 24 * 60 * 60 },
  callbacks: createAuthCallbacks(),
};
