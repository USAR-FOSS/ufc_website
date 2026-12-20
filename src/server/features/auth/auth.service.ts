import "server-only";
import type { Prisma } from "@prisma/client";
import { invalidateCache } from "@/server/cache/cache";
import { isAdminAccount } from "@/server/auth/roles";
import { prisma } from "@/server/db/prisma";
import { clearNeedsSignIn } from "@/server/auth/reauth";
import { clearPollBackoff } from "@/server/features/live/poll-state";
import { NEVER_EXPIRES } from "@/server/integrations/github-token";
import { encryptToken } from "@/server/security/token-encryption";

export interface GitHubIdentity {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
}

const resolveRole = (githubId: string, githubUsername: string): "ADMIN" | "MAINTAINER" =>
  isAdminAccount({ githubId, githubUsername }) ? "ADMIN" : "MAINTAINER";

export interface AuthServiceDeps {
  userFindUnique: (args: { where: { githubId: string }; include: { githubStats: { select: { id: true } } } }) => Promise<{
    id: string;
    name: string | null;
    email: string | null;
    avatar: string | null;
    githubUsername: string | null;
    role: string;
    leetcodeUsername: string | null;
    githubStats: { id: string } | null;
  } | null>;
  userFindFirst: (args: Prisma.UserFindFirstArgs) => Promise<{
    id: string;
    name?: string | null;
    email?: string | null;
    avatar?: string | null;
    githubUsername?: string | null;
    role?: string;
    leetcodeUsername?: string | null;
    githubStats?: { id: string } | null;
  } | null>;
  userUpdateMany: (args: Prisma.UserUpdateManyArgs) => Promise<{ count: number }>;
  userUpdate: (args: { where: { id: string }; data: Prisma.UserUpdateInput }) => Promise<{
    id: string;
    role: string;
    githubUsername: string | null;
    leetcodeUsername: string | null;
  }>;
  userCreate: (args: { data: Prisma.UserCreateInput }) => Promise<{
    id: string;
    role: string;
    githubUsername: string | null;
    leetcodeUsername: string | null;
  }>;
  clearNeedsSignIn: typeof clearNeedsSignIn;
  clearPollBackoff: typeof clearPollBackoff;
  invalidateCache: typeof invalidateCache;
  encryptToken: typeof encryptToken;
}

const defaultDeps: AuthServiceDeps = {
  userFindUnique: (args) => prisma.user.findUnique(args),
  userFindFirst: (args) =>
    prisma.user.findFirst(args) as Promise<ReturnType<AuthServiceDeps["userFindFirst"]> extends Promise<infer T> ? T : never>,
  userUpdateMany: (args) => prisma.user.updateMany(args),
  userUpdate: (args) => prisma.user.update(args),
  userCreate: (args) => prisma.user.create(args),
  clearNeedsSignIn,
  clearPollBackoff,
  invalidateCache,
  encryptToken,
};

/** Provisions and links the local profile to GitHub's immutable account identifier. */
export function createAuthService(deps: AuthServiceDeps = defaultDeps) {
  return {
    /**
     * `tokens` is what GitHub handed over with the access token: a refresh token and the time (in seconds since 1970) the access token stops
     * working. Signing in also puts the member back in good standing: they are no longer asked to sign in again, and the live poll tries them again.
     */
    async upsertGitHubUser(
      profile: GitHubIdentity,
      accessToken: string,
      tokens: { refreshToken?: string | null; expiresAt?: number | null } = {},
    ) {
      const githubId = String(profile.id);
      const role = resolveRole(githubId, profile.login);

      // An account is identified by GitHub's numeric id, which never changes. A username or an email can be handed on to somebody else, so
      // they are never enough to be treated as the same person. The one exception: a profile made before it had an id (it has none yet) is
      // linked by its email.
      const existingUser =
        (await deps.userFindUnique({
          where: { githubId },
          include: { githubStats: { select: { id: true } } },
        })) ??
        (profile.email
          ? await deps.userFindFirst({
              where: { email: profile.email, githubId: null },
              include: { githubStats: { select: { id: true } } },
            })
          : null);

      // githubUsername is @unique, so if existingUser already owns profile.login no other profile can hold it.
      let detachedUsername = false;
      if (existingUser?.githubUsername !== profile.login) {
        const cleared = await deps.userUpdateMany({
          where: {
            githubUsername: profile.login,
            ...(existingUser ? { id: { not: existingUser.id } } : {}),
            OR: [{ githubId: null }, { githubId: { not: githubId } }],
          },
          data: { githubUsername: null },
        });
        detachedUsername = cleared.count > 0;
      }

      // email is @unique, so only check for conflicts when this profile does not already own profile.email.
      const emailTaken =
        !!profile.email &&
        existingUser?.email !== profile.email &&
        !!(await deps.userFindFirst({
          where: { email: profile.email, ...(existingUser ? { id: { not: existingUser.id } } : {}) },
          select: { id: true },
        }));

      const nextName = existingUser?.name ?? profile.name ?? profile.login;
      const now = new Date();
      const data = {
        githubId,
        githubUsername: profile.login,
        email: emailTaken ? undefined : (profile.email ?? undefined),
        avatar: profile.avatar_url ?? undefined,
        name: nextName,
        lastActive: now,
        role,
        githubTokenCiphertext: deps.encryptToken(accessToken),
        githubTokenUpdatedAt: now,
        githubRefreshTokenCiphertext: tokens.refreshToken ? deps.encryptToken(tokens.refreshToken) : null,
        // If GitHub reports no expiry this token does not run out. (A row with no expiry at all is one from before this was recorded.)
        githubTokenExpiresAt: tokens.expiresAt ? new Date(tokens.expiresAt * 1000) : NEVER_EXPIRES,
      };

      const user = existingUser
        ? await deps.userUpdate({ where: { id: existingUser.id }, data })
        : await deps.userCreate({ data: { ...data } });

      const nextAvatar = profile.avatar_url ?? existingUser?.avatar ?? null;
      const publicMemberChanged =
        !existingUser ||
        detachedUsername ||
        existingUser.githubUsername !== profile.login ||
        existingUser.avatar !== nextAvatar ||
        existingUser.name !== nextName;

      // A fresh sign in is a good token: stop asking them to sign in again, and let the live poll try them again straight away.
      await Promise.all([
        deps.clearNeedsSignIn(user.id),
        deps.clearPollBackoff(user.id),
        ...(publicMemberChanged ? [deps.invalidateCache("members")] : []),
      ]);
      console.info(
        `Sign in for ${profile.login}: GitHub token ${tokens.expiresAt ? `expires ${new Date(tokens.expiresAt * 1000).toISOString()}` : "has no expiry"}, refresh token ${tokens.refreshToken ? "received" : "not received"}.`,
      );
      return {
        ...user,
        hasStoredStats: Boolean(existingUser?.githubStats),
      };
    },
  };
}

export const authService = createAuthService();
