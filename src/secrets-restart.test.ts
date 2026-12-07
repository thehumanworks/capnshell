import assert from "node:assert/strict";
import test from "node:test";
import type { ControlConnection } from "./commands/daemon.js";
import { handOnTo, successorEnv, takeKeyVariable } from "./commands/secrets-restart.js";

// The restart worker's steps with a key kept in CNS_SECRETS_KEY (commands/secrets-restart.ts). Fake keys.
const KEY = "ab".repeat(32);
const SHELL = "cd".repeat(32);
const SELF = "self-public-key";
const NOW = Date.UTC(2026, 11, 6, 12);

test("the worker takes the variable out of its own environment, and gives the next daemon the key handed on, or else its shell's", () => {
  const env: NodeJS.ProcessEnv = { CNS_SECRETS_KEY: SHELL, PATH: "/bin" };
  assert.equal(takeKeyVariable(env), SHELL);
  assert.deepEqual(env, { PATH: "/bin" });
  assert.equal(takeKeyVariable(env), undefined);
  assert.deepEqual(successorEnv({ privateKey: KEY, until: null }, SHELL), { CNS_SECRETS_KEY: KEY });
  // An unlock with an end goes over the control connection instead, for the time left: no variable.
  assert.deepEqual(successorEnv({ privateKey: KEY, until: NOW }, SHELL), {});
  assert.deepEqual(successorEnv(undefined, SHELL), { CNS_SECRETS_KEY: SHELL });
  assert.deepEqual(successorEnv(undefined, undefined), {});
});

/** A daemon that answers with `identity` and `unlocked`, and records the unlocks it is given. */
function daemon(identity: string, unlocked: boolean) {
  const unlocks: [string, number | null][] = [];
  const remote = {
    status: async () => ({ identity: { publicKey: identity, fingerprint: "f" } }),
    secretsStatus: async () => ({ unlocked }),
    secretsUnlock: async (key: string, ms: number | null) => { unlocks.push([key, ms]); return { unlocked: true }; },
  };
  return { connection: { remote, controller: {}, close() {} } as unknown as ControlConnection, unlocks };
}

test("the next daemon is unlocked over its control connection only when it is this device's and lacks the key, for the time left", async () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const timed = daemon(SELF, false);
  await handOnTo(timed.connection, { privateKey: KEY, until: NOW + 60_000 }, SELF, log, NOW);
  assert.deepEqual(timed.unlocks, [[KEY, 60_000]]);
  const always = daemon(SELF, false);
  await handOnTo(always.connection, { privateKey: KEY, until: null }, SELF, log, NOW);
  assert.deepEqual(always.unlocks, [[KEY, null]]);
  // From its environment already, another device's, or with the time up: nothing is handed to it.
  for (const [other, handed] of [[daemon(SELF, true), null], [daemon("another-device", false), null], [daemon(SELF, false), NOW + 500]] as const) {
    await handOnTo(other.connection, { privateKey: KEY, until: handed }, SELF, log, NOW);
    assert.deepEqual(other.unlocks, []);
  }
  await handOnTo(daemon(SELF, false).connection, { privateKey: KEY, until: null }, undefined, log, NOW);
  assert.ok(lines.every((line) => !line.includes(KEY)));
  assert.match(lines.join("\n"), /not this device's, so this device's secrets key was not handed to it\. Secrets stay locked\. Run: CNS_SECRETS_KEY=\.\.\. cns secret unlock/);
});
