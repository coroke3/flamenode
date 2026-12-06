import assert from "node:assert/strict";
import { test } from "node:test";
import { logSafeAuthError } from "./safeLogger.ts";

test("Auth.jsのerror loggerはSQL params・message・stackを出力しない", () => {
  const originalError = console.error;
  const lines = [];
  console.error = (...values) => lines.push(values.map(String).join(" "));
  try {
    const error = Object.assign(
      new Error("select * from session where token=? params: session-secret"),
      {
        type: "SessionTokenError",
        stack: "Drizzle stack with session-secret",
      },
    );
    logSafeAuthError(error);
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(lines, ["[auth][error] SessionTokenError"]);
  assert.doesNotMatch(lines.join(" "), /session-secret|select|Drizzle/);
});

test("不正なAuth.js error typeは固定ラベルへ置換する", () => {
  const originalError = console.error;
  const lines = [];
  console.error = (...values) => lines.push(values.map(String).join(" "));
  try {
    logSafeAuthError(Object.assign(new Error("private"), { type: "token=secret" }));
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(lines, ["[auth][error] AUTH_ERROR"]);
});

test("Auth loggerはErrorのgetterとProxyが例外でも固定コードのみ出力する", () => {
  const originalError = console.error;
  const lines = [];
  console.error = (...values) => lines.push(values.map(String).join(" "));
  try {
    const brokenType = Object.defineProperty(new Error("secret=type"), "type", {
      get() { throw new Error("secret=type-getter"); },
    });
    const brokenName = Object.defineProperty(new Error("secret=name"), "name", {
      get() { throw new Error("secret=name-getter"); },
    });
    const brokenProxy = new Proxy(new Error("secret=proxy"), {
      get() { throw new Error("secret=proxy-getter"); },
    });
    assert.doesNotThrow(() => logSafeAuthError(brokenType));
    assert.doesNotThrow(() => logSafeAuthError(brokenName));
    assert.doesNotThrow(() => logSafeAuthError(brokenProxy));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(lines, Array(3).fill("[auth][error] AUTH_ERROR"));
  assert.doesNotMatch(lines.join(" "), /secret|getter|proxy/);
});

test("Auth loggerは不正なtypeを文字列化せず安全なnameへfallbackする", () => {
  const originalError = console.error;
  const lines = [];
  console.error = (...values) => lines.push(values.map(String).join(" "));
  try {
    const error = Object.assign(new Error("session-token-secret"), {
      type: { toString() { throw new Error("secret=coercion"); } },
    });
    assert.doesNotThrow(() => logSafeAuthError(error));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(lines, ["[auth][error] Error"]);
});

test("Auth loggerの診断先が例外を投げても認証処理へ伝播しない", () => {
  const originalError = console.error;
  console.error = () => { throw new Error("failed log sink"); };
  try {
    assert.doesNotThrow(() => logSafeAuthError(Object.assign(new Error("private"), {
      type: "SessionTokenError",
    })));
  } finally {
    console.error = originalError;
  }
});

test("Auth loggerは許可された固定ラベル以外のtype/nameを出力しない", () => {
  
  // A syntactically valid type/name is not evidence that it is a safe label.
  const expected = [
    "Error",
    "AuthError",
    "AdapterError",
    "AccessDenied",
    "CallbackRouteError",
    "ErrorPageLoop",
    "EventError",
    "InvalidCallbackUrl",
    "CredentialsSignin",
    "InvalidEndpoints",
    "InvalidCheck",
    "JWTSessionError",
    "MissingAdapter",
    "MissingAdapterMethods",
    "MissingAuthorize",
    "MissingSecret",
    "OAuthAccountNotLinked",
    "OAuthCallbackError",
    "OAuthProfileParseError",
    "SessionTokenError",
    "OAuthSignInError",
    "EmailSignInError",
    "SignOutError",
    "UnknownAction",
    "UnsupportedStrategy",
    "InvalidProvider",
    "UntrustedHost",
    "Verification",
    "MissingCSRF",
    "DuplicateConditionalUI",
    "MissingWebAuthnAutocomplete",
    "WebAuthnVerificationError",
    "AccountNotLinked",
    "ExperimentalFeatureNotEnabled",
  ];
  assert.equal(expected.length, 34);
  assert.equal(new Set(expected).size, 34);
  const fixtures = [
    ...expected.flatMap((label) => [
      [Object.assign(new Error("private"), { type: label, name: "Other" }), label],
      [Object.assign(new Error("private"), { name: label }), label],
      [Object.assign(new Error("private"), { type: label + "Canary", name: label }), "AUTH_ERROR"],
    ]),
    [Object.assign(new Error("private"), { type: "SyntheticCanary123" }), "AUTH_ERROR"],
    [Object.assign(new Error("private"), { name: "SyntheticCanary456" }), "AUTH_ERROR"],
    [Object.assign(new Error("private"), { type: "UnknownFutureAuthCode", name: "AdapterError" }), "AUTH_ERROR"],
    [Object.assign(new Error("private"), { name: "SessionTokenError" }), "SessionTokenError"],
    [Object.assign(new Error("private"), { type: "AdapterError" }), "AdapterError"],
    [Object.assign(new Error("private"), { type: "AuthError", name: "SignInError" }), "AuthError"],
    [Object.assign(new Error("private"), { name: "AuthError" }), "AuthError"],
    [Object.assign(new Error("private"), { type: "AuthErrorSyntheticCanary" }), "AUTH_ERROR"],
    [Object.assign(new Error("private"), { type: { toString() { throw new Error("private"); } } }), "Error"],
  ];
  
  const original = console.error;
  const calls = [];
  console.error = (...args) => calls.push(args);
  try {
    for (const [error] of fixtures) assert.doesNotThrow(() => logSafeAuthError(error));
    assert.deepEqual(calls, fixtures.map(([, label]) => ["[auth][error] " + label]));
  } finally { console.error = original; }
});
