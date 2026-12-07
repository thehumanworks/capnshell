import assert from "node:assert/strict";
import test from "node:test";
import { programEnv, SECRETS_KEY_VARIABLE } from "./program-env.js";

test("programEnv drops CNS_SECRETS_KEY in any case, as Windows reads names, and keeps every other variable", () => {
  const env = { PATH: "/bin", [SECRETS_KEY_VARIABLE]: "fake", cns_secrets_key: "fake", Cns_Secrets_Key: "fake", CNS_SECRETS_KEYS: "kept", EMPTY: undefined };
  assert.deepEqual(programEnv(env), { PATH: "/bin", CNS_SECRETS_KEYS: "kept", EMPTY: undefined });
  // The object given is left as it was.
  assert.equal(env[SECRETS_KEY_VARIABLE], "fake");
});
