import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLoginQuery } from "./login-query";

test("plain login query defaults all flags off with no hint", () => {
  assert.deepEqual(parseLoginQuery(new URLSearchParams()), {
    reauth: false,
    githubStep: false,
  });
});

test("reauth=1 turns on the reconnect notice while other values do not", () => {
  assert.deepEqual(parseLoginQuery(new URLSearchParams("reauth=1")), {
    reauth: true,
    githubStep: false,
  });
  assert.deepEqual(parseLoginQuery(new URLSearchParams("reauth=true")), {
    reauth: false,
    githubStep: false,
  });
});

test("step=github triggers the GitHub step while other values do not", () => {
  assert.deepEqual(parseLoginQuery(new URLSearchParams("step=github")), {
    reauth: false,
    githubStep: true,
  });
  assert.deepEqual(parseLoginQuery(new URLSearchParams("step=oidc")), {
    reauth: false,
    githubStep: false,
  });
});

test("valid GitHub username hints are kept and invalid hints are ignored", () => {
  assert.deepEqual(parseLoginQuery(new URLSearchParams("step=github&hint=octo-cat1")), {
    reauth: false,
    githubStep: true,
    hint: "octo-cat1",
  });
  assert.deepEqual(parseLoginQuery(new URLSearchParams(`step=github&hint=${"a".repeat(39)}`)), {
    reauth: false,
    githubStep: true,
    hint: "a".repeat(39),
  });

  for (const bad of ["", "bad hint", "bad_hint", "bad@example.com", "a/b", "a".repeat(40)]) {
    assert.deepEqual(parseLoginQuery(new URLSearchParams({ step: "github", hint: bad })), {
      reauth: false,
      githubStep: true,
    });
  }
});

test("combined query parameters preserve every valid flag together", () => {
  assert.deepEqual(parseLoginQuery(new URLSearchParams("reauth=1&step=github&hint=octocat")), {
    reauth: true,
    githubStep: true,
    hint: "octocat",
  });
  assert.deepEqual(parseLoginQuery(new URLSearchParams("reauth=1&step=github&hint=not!valid")), {
    reauth: true,
    githubStep: true,
  });
});
