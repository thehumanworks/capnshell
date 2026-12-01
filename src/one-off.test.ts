import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Command, runSync, silent } from "./cli-kit.js";
import type { CodeRunConfig } from "./commands/one-off-cli.js";
import { makePrivateDirectory } from "./config.js";
import { fingerprint } from "./identity.js";
import type { Clock } from "./invites.js";
import {
  ALREADY_USED, createOneOff, decodeOneOff, looksLikeOneOffCode, NOTHING_TO_RUN, ONE_OFF_DECISION_MS, ONE_OFF_ENDED, ONE_OFF_PREFIX,
  OneOffApi, OneOffBook, type Ran, type RunRequest,
} from "./one-off.js";
import { INVITE_PREFIX } from "./pairing.js";
import { missingValue, peerCommands } from "./peer-commands.js";
import { savePairedPeer } from "./peers.js";
import { TEST_TMP } from "./test-support.js";

const TTL = 5 * 60 * 1000;
const ASKER = "A".repeat(43);
const STRANGER = "S".repeat(43);
const SECRET = new Uint8Array(16).fill(7);
const REQUEST: RunRequest = { name: "laptop", command: "uname -a" };
const RAN: Ran = { exitCode: 0, signal: null, signalNumber: null, timedOut: false, elapsedMs: 12 };

/** A clock whose timers run only when a test moves it on. */
class TestClock implements Clock {
  #now = 1_000_000;
  #timers = new Set<{ at: number; run: () => void }>();
  now() { return this.#now; }
  set(run: () => void, ms: number) { const timer = { at: this.#now + ms, run }; this.#timers.add(timer); return timer; }
  clear(timer: unknown) { this.#timers.delete(timer as never); }
  advance(ms: number) {
    this.#now += ms;
    for (const timer of [...this.#timers].sort((a, b) => a.at - b.at)) {
      if (timer.at > this.#now || !this.#timers.has(timer)) continue;
      this.#timers.delete(timer);
      timer.run();
    }
  }
}

/** A promise's outcome so far, read after pending callbacks ran. */
function watch<T>(promise: Promise<T>) {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: unknown } = { state: "pending" };
  promise.then((value) => { seen.state = "resolved"; seen.value = value; }, (error: Error) => { seen.state = "rejected"; seen.value = error.message; });
  return seen;
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

type Phase = "open" | "asked" | "running";
/** A code in `phase`, with cns serve waiting on it, and once asked, the asking device waiting too. */
function codeIn(phase: Phase) {
  const clock = new TestClock();
  const book = new OneOffBook(clock);
  const stopped: string[] = [];
  book.open("one", SECRET, clock.now() + TTL, TTL);
  const serve = watch(book.awaitAsk("one"));
  const device = phase === "open" ? undefined : watch(book.ask("one", ASKER, REQUEST, (why) => stopped.push(why)));
  const ended = phase === "running" ? watch(book.decide("one", true)) : undefined;
  return { clock, book, serve, device, ended, stopped };
}

test("a code proves a connection only while open and unexpired", () => {
  const { clock, book } = codeIn("open");
  assert.deepEqual(book.secretFor("one"), SECRET);
  assert.equal(book.secretFor("other"), undefined);
  clock.advance(TTL - 1);
  assert.deepEqual(book.secretFor("one"), SECRET);
  clock.advance(1);
  assert.equal(book.secretFor("one"), undefined);
  assert.equal(book.phase("one"), undefined);
});

test("the first device to ask takes the code: its secret stops working and a second ask is refused", async () => {
  const { book, serve, device } = codeIn("asked");
  await settle();
  assert.equal(book.phase("one"), "asked");
  assert.equal(book.secretFor("one"), undefined);
  assert.deepEqual(serve, { state: "resolved", value: { peer: ASKER, fingerprint: fingerprint(ASKER), request: REQUEST } });
  assert.equal(device!.state, "pending");
  assert.throws(() => book.ask("one", STRANGER, REQUEST, () => {}), { message: ALREADY_USED });
  assert.throws(() => book.ask("gone", STRANGER, REQUEST, () => {}), { message: ALREADY_USED });
});

test("allowing runs the command and tells cns serve how it ended; declining tells the device and ends the code", async () => {
  const running = codeIn("running");
  await settle();
  assert.deepEqual(running.device, { state: "resolved", value: true });
  assert.equal(running.book.phase("one"), "running");
  running.book.finished("one", RAN);
  await settle();
  assert.deepEqual(running.ended, { state: "resolved", value: RAN });
  assert.equal(running.book.phase("one"), undefined);
  assert.deepEqual(running.stopped, []);

  const declined = codeIn("asked");
  const answer = watch(declined.book.decide("one", false));
  await settle();
  assert.deepEqual(declined.device, { state: "resolved", value: false });
  assert.deepEqual(answer, { state: "resolved", value: undefined });
  assert.equal(declined.book.phase("one"), undefined);

  // Nothing to decide before a device asked.
  const early = watch(codeIn("open").book.decide("one", true));
  await settle();
  assert.deepEqual(early, { state: "rejected", value: NOTHING_TO_RUN });
});

test("a command that fails tells cns serve why", async () => {
  const { book, ended } = codeIn("running");
  book.finished("one", new Error("spawn failed"));
  await settle();
  assert.deepEqual(ended, { state: "rejected", value: "spawn failed" });
});

// Every way a code ends early, from every state it can end in: who hears why, and whether a running command is stopped.
const endings: Array<{ phase: Phase; event: string; act: (code: ReturnType<typeof codeIn>) => void; why?: string }> = [
  { phase: "open", event: "expires", act: ({ clock }) => clock.advance(TTL), why: ONE_OFF_ENDED.expired },
  { phase: "asked", event: "nobody decides", act: ({ clock }) => clock.advance(ONE_OFF_DECISION_MS), why: ONE_OFF_ENDED.undecided },
  { phase: "asked", event: "the device leaves", act: ({ book }) => book.left("one", ASKER), why: ONE_OFF_ENDED.left },
  { phase: "running", event: "the device leaves", act: ({ book }) => book.left("one", ASKER), why: ONE_OFF_ENDED.left },
  { phase: "open", event: "another device leaves", act: ({ book }) => book.left("one", STRANGER) },
  { phase: "asked", event: "another device leaves", act: ({ book }) => book.left("one", STRANGER) },
  ...(["open", "asked", "running"] as const).flatMap((phase) => [
    { phase, event: "cns serve stops", act: ({ book }: ReturnType<typeof codeIn>) => book.cancel("one"), why: ONE_OFF_ENDED.cancelled },
    { phase, event: "the daemon stops", act: ({ book }: ReturnType<typeof codeIn>) => book.endAll(), why: ONE_OFF_ENDED.stopped },
  ]),
];
for (const { phase, event, act, why } of endings) {
  test(`a code ${phase} when ${event}`, async () => {
    const code = codeIn(phase);
    await settle();
    act(code);
    await settle();
    if (!why) {
      assert.equal(code.book.phase("one"), phase);
      return;
    }
    assert.equal(code.book.phase("one"), undefined);
    assert.equal(code.book.secretFor("one"), undefined);
    if (phase === "open") assert.deepEqual(code.serve, { state: "rejected", value: why });
    // A device already allowed keeps its answer; one waiting hears why.
    if (phase === "asked") assert.deepEqual(code.device, { state: "rejected", value: why });
    if (phase === "running") assert.deepEqual(code.ended, { state: "rejected", value: why });
    assert.deepEqual(code.stopped, phase === "open" ? [] : [why]);
  });
}

test("a whole code carries the ticket under its own prefix, never as an invite", () => {
  const code = createOneOff("K".repeat(43), ["ws://127.0.0.1:7000"], TTL, "studio");
  assert.ok(code.text.startsWith(ONE_OFF_PREFIX));
  const ticket = decodeOneOff(code.text);
  assert.deepEqual([ticket.id, ticket.key, ticket.addresses, ticket.name], [code.id, code.key, code.addresses, "studio"]);
  assert.throws(() => decodeOneOff(INVITE_PREFIX + code.text.slice(ONE_OFF_PREFIX.length)), /A one-off code is a number and three words, or a whole cnsrun1: string/);
  assert.throws(() => decodeOneOff(`${ONE_OFF_PREFIX}!!`), /not readable/);
  assert.throws(() => decodeOneOff(code.text, code.expiresAt), /This one-off code has expired\. Run cns serve on the other device for a new code\./);
});

test("cns run tells a code from a device's name by its shape", () => {
  for (const code of ["42-orbit-canyon-velvet", "7-ORBI-cany-VELV", "999999-abandon-ability-able", `${ONE_OFF_PREFIX}eyJ2Ijox`]) assert.ok(looksLikeOneOffCode(code), code);
  for (const name of ["studio", "42", "42-orbit-canyon", "42-orbit-canyon-velvet-x", "0-orbit-canyon-velvet", "42-orb-canyon-velvet", "42-qqqq-canyon-velvet", "1234567-orbit-canyon-velvet", "cns1:abc"]) {
    assert.equal(looksLikeOneOffCode(name), false, name);
  }
});

test("a device that proved a code gets one call, which asks to run one command", async () => {
  const asked: RunRequest[] = [];
  let closed = 0;
  const api = new OneOffApi(async (request) => { asked.push(request); return { ...RAN }; }, () => { closed++; });
  const sink = { output() {} };
  assert.deepEqual(await api.run({ ...REQUEST, cwd: "/srv" }, sink), RAN);
  assert.deepEqual(asked, [{ ...REQUEST, cwd: "/srv" }]);
  await assert.rejects(api.run(REQUEST, sink), { message: ALREADY_USED });
  // Checked at the trust boundary: no variables, a name that is one, a command.
  const fresh = () => new OneOffApi(async () => ({ ...RAN }));
  await assert.rejects(fresh().run({ ...REQUEST, env: { PATH: "/tmp" } }, sink));
  await assert.rejects(fresh().run({ ...REQUEST, name: "a b" }, sink));
  await assert.rejects(fresh().run({ ...REQUEST, command: " " }, sink));
  await assert.rejects(fresh().run(REQUEST, undefined as never), /A sink/);
  assert.deepEqual(Object.getOwnPropertyNames(OneOffApi.prototype).sort(), ["constructor", "run"]);
  api[Symbol.dispose]();
  api[Symbol.dispose]();
  assert.equal(closed, 1);
});

/**
 * This test's own configuration, with no paired device, until the test ends; and what cns run makes
 * of `argv` when it names a one-off code. Each test sets the configuration once, so the hook that
 * puts it back restores what the next test file expects.
 */
async function codeRuns(t: test.TestContext) {
  const dir = await mkdtemp(path.join(TEST_TMP, "cns-one-off-"));
  makePrivateDirectory(dir);
  const before = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(async () => {
    if (before === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = before;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    save(name: string) { savePairedPeer(name, { publicKey: "K".repeat(43), addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["shell"] } }); },
    parse(argv: string[]): CodeRunConfig | undefined {
      let config: CodeRunConfig | undefined;
      const root = Command.make("cns").pipe(Command.withSubcommands(peerCommands(() => { throw new Error("A paired device's command."); }, undefined, undefined, (parsed) => { config = parsed; })));
      runSync(root, ["run", ...argv], { version: "", output: silent, missingValue });
      return config;
    },
  };
}

test("cns run takes a code, typed with dashes or spaces, with the options that apply to a device that is not paired", async (t) => {
  const { save, parse } = await codeRuns(t);
  assert.deepEqual(parse(["42-orbit-canyon-velvet", "--", "uname", "-a"]), { code: "42-orbit-canyon-velvet", command: "uname -a", stdin: true });
  assert.deepEqual(parse(["42", "ORBI", "cany", "velv", "-n", "--cwd", "/srv", "--timeout", "500", "--", "make"]),
    { code: "42-ORBI-cany-velv", command: "make", cwd: "/srv", timeoutMs: 500, stdin: false });
  assert.deepEqual(parse([`${ONE_OFF_PREFIX}eyJ2IjoxfQ`, "--", "true"]), { code: `${ONE_OFF_PREFIX}eyJ2IjoxfQ`, command: "true", stdin: true });
  for (const [argv, message] of [
    [["42-orbit-canyon-velvet", "true"], /run requires -- before its command: cns run 42-orbit-canyon-velvet -- command\./],
    [["42-orbit-canyon-velvet", "--secret", "KEY", "--", "true"], /--secret needs a paired device/],
    [["42-orbit-canyon-velvet", "--at", "18:00", "--", "true"], /--at needs a paired device/],
    [["42-orbit-canyon-velvet", "--", " "], /Command must contain 1-8192 characters\./],
    // A name not shaped as a code is a paired device's, or none.
    [["studio", "--", "true"], /No paired device is saved as studio\./],
    [["42-orbit-canyon", "--", "true"], /No paired device is saved as 42-orbit-canyon\./],
  ] as const) assert.throws(() => parse([...argv]), message);
  // A paired device of that name is the device.
  save("42-orbit-canyon-velvet");
  assert.throws(() => parse(["42-orbit-canyon-velvet", "--", "true"]), /A paired device's command\./);
});
