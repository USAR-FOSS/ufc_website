const GITHUB_USERNAME_HINT = /^[A-Za-z0-9-]{1,39}$/;

export interface LoginQueryState {
  reauth: boolean;
  githubStep: boolean;
  hint?: string;
}

export interface SearchParamsLike {
  get(name: string): string | null;
}

/** Extracts and validates the login query flags (`reauth`, `step`, and `hint`) on the client. */
export function parseLoginQuery(params: SearchParamsLike): LoginQueryState {
  const reauth = params.get("reauth") === "1";
  const githubStep = params.get("step") === "github";
  const rawHint = params.get("hint");
  // `hint` only suggests an account to GitHub, so it is cut down to what a GitHub username can be.
  const hint = rawHint && GITHUB_USERNAME_HINT.test(rawHint) ? rawHint : undefined;

  return {
    reauth,
    githubStep,
    ...(hint ? { hint } : {}),
  };
}
