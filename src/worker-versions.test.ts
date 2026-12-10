import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import manifest from "../package.json" with { type: "json" };
import { AuthError, authExitCode } from "./auth.js";
import { doctor as doctorCommand } from "./commands/pairing-cli.js";
import { openSocket } from "./connect.js";
import { openDeviceLink } from "./device-link.js";
import { generateIdentity } from "./identity.js";
import { savePairedPeer } from "./peers.js";
import { selfCheck, type SelfFacts } from "./self-check.js";
import { launchCli, unusedPort } from "./test-support.js";
import { CNS_VERSION, compareVersions } from "./version.js";
import { checkWorker, checkWorkers, hintedError, MIN_GATEWAY, MIN_RELAY, redeployAdvice, relayDialHints, statedVersion, usesGateway, withHint, WRANGLER, type WorkerCheck } from "./worker-versions.js";

const KEY = "K".repeat(43);

/**
 * A stand-in for the relay and gateway Workers: `/relay` and `/` answer `page` with `status`
 * (after `delayMs`), and the relay's dial path answers 404, as one with no such device does.
 * `asked` counts the requests for each path.
 */
function fakeWorker(t: TestContext, served: { page: string; status?: number; delayMs?: number; location?: string }) {
  const asked: Record<string, number> = {};
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      asked[pathname] = (asked[pathname] ?? 0) + 1;
      if (pathname.includes("/v1/dial/")) return new Response("No device with this key is registered at this relay.", { status: 404 });
      if (served.delayMs) await Bun.sleep(served.delayMs);
      return new Response(served.page, { status: served.status ?? 200, headers: served.location ? { location: served.location } : {} });
    },
  });
  t.after(() => server.stop(true));
  return { asked, http: `http://127.0.0.1:${server.port}`, ws: `ws://127.0.0.1:${server.port}` };
}

test("MIN_RELAY and MIN_GATEWAY are plain versions, no newer than this cns and no older than Workers that print one", () => {
  for (const minimum of [MIN_RELAY, MIN_GATEWAY]) {
    assert.match(minimum, /^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
    assert.ok(compareVersions(minimum, manifest.version) <= 0, `${minimum} is newer than package.json's ${manifest.version}`);
    // Before 1.4.0 a Worker printed no version, so a lower minimum would change nothing.
    assert.ok(compareVersions(minimum, "1.4.0") >= 0, `${minimum} is older than 1.4.0`);
  }
});

test("every wrangler command cns, its READMEs and the Workers' configuration give runs the one pinned wrangler", async () => {
  const root = path.join(import.meta.dir, "..");
  const files = ["README.md", "relay/*", "gateway/*", "skills/*/SKILL.md", "src/**/*.ts"].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(root)])
    .filter((file) => file !== path.join("src", "worker-versions.test.ts"));
  const unpinned = (await Promise.all(files.map(async (file) => [...(await Bun.file(path.join(root, file)).text()).matchAll(/npx wrangler(@[^\s`'"]*)?/g)]
    // A test's regular expression escapes the dots.
    .filter((match) => match[1]?.replaceAll("\\", "") !== `@${WRANGLER.split("@")[1]}`).map((match) => `${file}: ${match[0]}`)))).flat();
  assert.deepEqual(unpinned, []);
  assert.ok(files.includes(path.join("gateway", "README.md")) && files.includes(path.join("src", "commands", "gateway.ts")));
});

test("tools/wrangler, which scripts/deploy-workers.ts runs, locks the one pinned wrangler", async () => {
  const root = path.join(import.meta.dir, "..");
  const tools = await Bun.file(path.join(root, "tools", "wrangler", "package.json")).json() as { dependencies: Record<string, string> };
  assert.deepEqual(tools.dependencies, { wrangler: WRANGLER.split("@")[1] });
  assert.ok((await Bun.file(path.join(root, "tools", "wrangler", "bun.lock")).text()).includes(`"${WRANGLER}"`), "tools/wrangler/bun.lock locks another wrangler: bun install there");
});

test("a Worker's version is read only as three numbers on its first line, never as whatever it sent", () => {
  assert.equal(statedVersion("relay", "cns relay 2.20.0\n"), "2.20.0");
  assert.equal(statedVersion("relay", "cns relay 10.0.12"), "10.0.12");
  assert.equal(statedVersion("gateway", "cns gateway 2.6.0\nAdd https://gateway.example/mcp as a custom connector in Claude.\n"), "2.6.0");
  // Exactly the name, as a Worker from before 1.4.0 printed: no version.
  assert.equal(statedVersion("relay", "cns relay\n"), null);
  assert.equal(statedVersion("gateway", "cns gateway\nAdd https://gateway.example/mcp as a custom connector in Claude.\n"), null);
  for (const text of ["cns relay 2.20.0-rc.1\n", "cns relay 2.20\n", "cns relay v2.20.0\n", "cns relay 2.20.0 \n", "cns relay 2.20.0\u001b]0;owned\u0007\n", "cns relay \n", "cns relayed\n",
    "cns relay 1234567.0.0\n", " cns relay 2.20.0\n", "Not found", "", "<html>cns relay 2.20.0</html>", "cns gateway 2.20.0\n"]) {
    assert.equal(statedVersion("relay", text), undefined, JSON.stringify(text));
  }
  assert.equal(statedVersion("gateway", "cns relay 2.20.0\n"), undefined);
});

test("a Worker on what this cns needs or later is current, one before it or that prints only its name is older, and either is one GET", async (t) => {
  const cases: Array<[string, WorkerCheck["result"], string | null]> = [
    [`cns relay ${CNS_VERSION}\n`, "current", CNS_VERSION],
    [`cns relay ${MIN_RELAY}\n`, "current", MIN_RELAY],
    ["cns relay 1.3.9\n", "older", "1.3.9"],
    // A relay from before 1.4.0.
    ["cns relay\n", "older", null],
  ];
  for (const [page, result, version] of cases) {
    const fake = fakeWorker(t, { page });
    const check = await checkWorker("relay", `${fake.http}/relay`);
    assert.deepEqual(check, { worker: "relay", url: `${fake.http}/relay`, result, version }, JSON.stringify(page));
    assert.deepEqual(fake.asked, { "/relay": 1 });
  }
  const gateway = fakeWorker(t, { page: "cns gateway 2.5.0\nAdd it as a custom connector.\n" });
  assert.deepEqual(await checkWorker("gateway", `${gateway.http}/`), { worker: "gateway", url: `${gateway.http}/`, result: "older", version: "2.5.0" });
  // A huge page costs no more than its start.
  const big = fakeWorker(t, { page: `cns relay ${CNS_VERSION}\n${"x".repeat(4 * 1024 * 1024)}` });
  assert.equal((await checkWorker("relay", `${big.http}/relay`)).result, "current");
});

test("an answer that is not a cns Worker's, as from a captive portal or a proxy, is not checked, never older, and a redirect is not followed", async (t) => {
  const portal = fakeWorker(t, { page: "<html><title>Sign in to the Wi-Fi</title></html>" });
  const cases: Array<[{ page: string; status?: number; location?: string }, string]> = [
    // A captive portal's own page, and a proxy's 404 or error.
    [{ page: "<html><title>Sign in to the Wi-Fi</title></html>" }, "it did not answer as a cns relay"],
    [{ page: "Not found", status: 404 }, "it did not answer as a cns relay (HTTP 404)"],
    [{ page: "oops", status: 503 }, "it did not answer as a cns relay (HTTP 503)"],
    [{ page: "cns relay 99.0.0\u001b[2J\n" }, "it did not answer as a cns relay"],
    [{ page: "", status: 302, location: `${portal.http}/login` }, "it did not answer as a cns relay (HTTP 302)"],
  ];
  for (const [served, detail] of cases) {
    const fake = fakeWorker(t, served);
    assert.deepEqual(await checkWorker("relay", `${fake.http}/relay`), { worker: "relay", url: `${fake.http}/relay`, result: "not checked", detail }, JSON.stringify(served));
  }
  // The redirect was not followed to the portal it names.
  assert.deepEqual(portal.asked, {});
  const gateway = fakeWorker(t, { page: "<html>Sign in</html>" });
  assert.deepEqual(await checkWorker("gateway", `${gateway.http}/`), { worker: "gateway", url: `${gateway.http}/`, result: "not checked", detail: "it did not answer as a cns gateway" });
});

test("a Worker that cannot be reached or is slow is not checked, within the time limit", async (t) => {
  const closed = `http://127.0.0.1:${await unusedPort("127.0.0.1")}/relay`;
  const unreachable = await checkWorker("relay", closed);
  assert.equal(unreachable.result, "not checked");
  assert.match((unreachable as { detail: string }).detail, /^cannot reach it: /);
  const slow = fakeWorker(t, { page: `cns relay ${CNS_VERSION}\n`, delayMs: 5000 });
  const started = Date.now();
  assert.deepEqual(await checkWorker("relay", `${slow.http}/relay`, 200), { worker: "relay", url: `${slow.http}/relay`, result: "not checked", detail: "no answer within 0.2 s" });
  assert.ok(Date.now() - started < 2000);
});

test("cns doctor checks the built-in relay at /relay, notes a custom relay without asking it, and the gateway only when given one", async (t) => {
  const builtIn = fakeWorker(t, { page: "cns relay\n" });
  const [relay] = await checkWorkers({ relay: `${builtIn.ws}/relay`, builtIn: `${builtIn.ws}/relay` });
  assert.deepEqual(relay, { worker: "relay", url: `${builtIn.http}/relay`, result: "older", version: null });
  const custom = fakeWorker(t, { page: "cns relay\n" });
  assert.deepEqual(await checkWorkers({ relay: custom.ws, builtIn: `${builtIn.ws}/relay` }), [
    { worker: "relay", url: custom.ws, result: "not checked", detail: "CNS_RELAY names a relay other than the built-in one" },
  ]);
  assert.deepEqual(custom.asked, {});
  // The relay off, and no gateway: nothing to check.
  assert.deepEqual(await checkWorkers({ relay: undefined }), []);
  const gateway = fakeWorker(t, { page: `cns gateway ${CNS_VERSION}\n` });
  assert.deepEqual(await checkWorkers({ relay: undefined, gateway: gateway.http }), [{ worker: "gateway", url: `${gateway.http}/`, result: "current", version: CNS_VERSION }]);
  assert.deepEqual(await checkWorkers({ relay: undefined, gateway: new Error("The gateway address must be a URL.") }), [
    { worker: "gateway", url: "CNS_GATEWAY", result: "not checked", detail: "The gateway address must be a URL." },
  ]);
});

const base = {
  identity: { fingerprint: "abcd-efgh", publicKey: KEY }, identityPath: "/cfg/identity.json", self: { version: CNS_VERSION, executable: "/opt/cns" }, paired: 1,
  daemon: { running: true, pid: 42, url: "ws://0.0.0.0:47381", identity: { fingerprint: "abcd-efgh", publicKey: KEY }, addresses: ["ws://100.101.102.103:47381"], version: CNS_VERSION },
} satisfies SelfFacts;

test("in cns doctor an older Worker is a warning with the command to deploy it and how to check; one not checked is a note; neither changes the exit status", () => {
  const relay = "https://cns.nothuman.work/relay";
  const stale = selfCheck({ ...base, workers: [{ worker: "relay", url: relay, result: "older", version: null }, { worker: "gateway", url: "https://gateway.cns.nothuman.work/", result: "current", version: CNS_VERSION }] });
  assert.equal(stale.exitCode, 0);
  assert.deepEqual(stale.report.problems, []);
  assert.deepEqual(stale.report.warnings, [
    `The relay at ${relay} prints no version, as a relay deployed before cns 1.4.0 does, and this cns needs one from ${MIN_RELAY} on, so dials through it can fail, as with a bare 404. ` +
    `Deploy it again from a checkout of cns ${CNS_VERSION} or later (relay/README.md): cd relay && npx wrangler@4.151.3 deploy. Then curl ${relay} should print cns relay ${CNS_VERSION}, or the later version deployed.`,
  ]);
  const text = stale.lines.join("\n");
  assert.match(text, new RegExp(`\nPaired: +1 device\nWorkers:\n  relay ${relay}: prints no version \\(deployed before cns 1\\.4\\.0\\); this cns needs ${MIN_RELAY.replaceAll(".", "\\.")} or later\n  gateway https://gateway\\.cns\\.nothuman\\.work/: cns ${CNS_VERSION.replaceAll(".", "\\.")}\n`));
  assert.equal(stale.lines.at(-1), "Ready for paired devices, with the warnings above.");
  const gateway = redeployAdvice({ worker: "gateway", url: "https://gateway.cns.nothuman.work/", result: "older", version: "2.5.0" });
  assert.match(gateway, /^The gateway at https:\/\/gateway\.cns\.nothuman\.work\/ runs cns 2\.5\.0, and this cns needs one from .* \(gateway\/README\.md\): cd gateway && npx wrangler@4\.151\.3 deploy\. Then curl https:\/\/gateway\.cns\.nothuman\.work\/ should print cns gateway /);

  const offline = selfCheck({ ...base, workers: [{ worker: "relay", url: relay, result: "not checked", detail: "no answer within 3 s" }] });
  assert.deepEqual([offline.exitCode, offline.report.warnings, offline.lines.at(-1)], [0, [], "Ready for paired devices."]);
  assert.ok(offline.lines.includes(`  relay ${relay}: not checked (no answer within 3 s)`));
  assert.equal(selfCheck(base).lines.some((line) => /Workers|gateway/.test(line)), false);
  // A device with problems keeps its exit status.
  assert.equal(selfCheck({ ...base, daemon: { running: false }, workers: stale.report.workers }).exitCode, selfCheck({ ...base, daemon: { running: false } }).exitCode);
});

test("only a device that uses a gateway has it checked: CNS_GATEWAY, a mesh's gateway, or the gateway's own pairing", () => {
  const device = (name: string, extra: Partial<{ addresses: string[]; outgoing: string[]; gateway: true; mesh: string }> = {}) =>
    ({ name, addresses: extra.addresses ?? [], grants: { incoming: [], outgoing: (extra.outgoing ?? []) as never[] }, ...extra.gateway ? { gateway: true as const } : {}, ...extra.mesh ? { mesh: extra.mesh } : {} });
  const studio = device("studio", { addresses: ["ws://10.0.0.2:47381"], outgoing: ["shell"] });
  assert.equal(usesGateway([studio, device("phone")], {}), false);
  assert.equal(usesGateway([studio], { CNS_GATEWAY: "https://gateway.example" }), true);
  assert.equal(usesGateway([studio, device("claude", { gateway: true })], {}), true);
  assert.equal(usesGateway([device("gateway")], {}), true);
  assert.equal(usesGateway([device("gateway-2")], {}), true);
  // A device of one's own that is called gateway, such as a router, is not the cns gateway.
  assert.equal(usesGateway([device("gateway", { addresses: ["ws://192.168.1.1:47381"] })], {}), false);
  assert.equal(usesGateway([device("gateway", { outgoing: ["files"] })], {}), false);
  // A mesh member is a daemon whose address and grants come over the link, so it can have neither yet; only the mesh's list says it is the gateway.
  assert.equal(usesGateway([device("gateway", { mesh: "home" })], {}), false);
  assert.equal(usesGateway([device("gateway", { mesh: "home", gateway: true })], {}), true);
});

test("a dial through an old relay that fails with a 404 gets the redeploy hint once per process, asking the relay once", async (t) => {
  const relay = fakeWorker(t, { page: "cns relay\n" });
  const hints = relayDialHints(relay.ws);
  const dial = `${relay.ws}/v1/dial/${KEY}`;
  // The error a real dial gets from a relay that answers 404.
  const failed = await openSocket(dial, AbortSignal.timeout(5000)).then(() => undefined, (error: unknown) => error);
  assert.match(String(failed), /404/);
  // A refusal comes from the device, a cancel from the caller, and a dial without this relay is not its doing: none asks it.
  assert.equal(await hints(new AuthError("not-paired", "This device is not paired with it."), ["ws://10.0.0.2:47381", dial]), undefined);
  assert.equal(await hints(failed, ["ws://10.0.0.2:47381"]), undefined);
  assert.equal(await hints(failed, [dial], AbortSignal.abort()), undefined);
  assert.equal(relay.asked["/"], undefined);
  const hint = await hints(failed, ["ws://10.0.0.2:47381", dial]);
  assert.equal(hint, redeployAdvice({ worker: "relay", url: relay.http, result: "older", version: null }));
  assert.match(hint!, /cd relay && npx wrangler@4\.151\.3 deploy\. Then curl http:\/\/127\.0\.0\.1:\d+ should print cns relay /);
  assert.equal(withHint("Cannot connect to studio: Expected 101 status code: 404", "Hint."), "Cannot connect to studio: Expected 101 status code: 404. Hint.");
  assert.equal(withHint("Timed out.", "Hint."), "Timed out. Hint.");
  // Once per process: a connection the relay closed later says nothing more, and the relay is not asked again.
  assert.equal(await hints(new AuthError("closed", "The other side closed the connection: The device left the relay."), [dial]), undefined);
  assert.deepEqual(relay.asked, { [`/v1/dial/${KEY}`]: 1, "/": 1 });
});

test("a dial through a current relay that fails gets no hint, and asks the relay only once however often it fails", async (t) => {
  const relay = fakeWorker(t, { page: `cns relay ${CNS_VERSION}\n` });
  const hints = relayDialHints(`${relay.ws}/relay`);
  const closed = new AuthError("closed", "The connection closed.");
  assert.equal(await hints(closed, [`${relay.ws}/relay/v1/dial/${KEY}`]), undefined);
  assert.equal(await hints(new Error("Cannot connect."), [`${relay.ws}/relay/v1/dial/${KEY}`]), undefined);
  assert.deepEqual(relay.asked, { "/relay": 1 });
  // Nor does a captive portal's page where the relay should be: no advice to redeploy a relay that is fine.
  const portal = fakeWorker(t, { page: "<html>Sign in to the Wi-Fi</html>" });
  assert.equal(await relayDialHints(portal.ws)(closed, [`${portal.ws}/v1/dial/${KEY}`]), undefined);
  // A relay that does not answer in time gives no hint either, and the dial's caller waits no longer than its own signal.
  const slow = fakeWorker(t, { page: "cns relay\n", delayMs: 5000 });
  const started = Date.now();
  assert.equal(await relayDialHints(slow.ws, 5000)(closed, [`${slow.ws}/v1/dial/${KEY}`], AbortSignal.timeout(200)), undefined);
  assert.ok(Date.now() - started < 2000);
});

test("a hint goes on a new error with the original as its cause: a DOMException is never written to, and an AuthError keeps its code and exit status", () => {
  const dom = new DOMException("The network is down", "NetworkError");
  // Setting message on a DOMException throws in Bun, which would replace the dial's own error.
  assert.throws(() => { (dom as { message: string }).message = "x"; }, TypeError);
  const hinted = hintedError(dom, "Hint.");
  assert.deepEqual([hinted.message, hinted.cause, dom.message], ["The network is down. Hint.", dom, "The network is down"]);
  for (const error of [new AuthError("closed", "The connection closed."), new AuthError("not-paired", "This device is not paired with it."), new Error("Permission denied: shell is not granted.")]) {
    const kept = hintedError(error, "Hint.");
    assert.equal(kept.message, `${error.message} Hint.`);
    assert.equal(kept instanceof AuthError, error instanceof AuthError);
    assert.equal((kept as AuthError).code, (error as AuthError).code);
    assert.equal(authExitCode(kept), authExitCode(error));
    assert.equal(kept.cause, error);
  }
});

/** A home and configuration directory of the test's own, so that no daemon, identity or record of this machine's is found. */
async function ownHome(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-hint-")));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CNS_CONFIG_DIR: process.env.CNS_CONFIG_DIR };
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, CNS_CONFIG_DIR: dir });
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("a command's dial that fails at an old relay carries the advice in its error, once per process", async (t) => {
  await ownHome(t);
  const relay = fakeWorker(t, { page: "cns relay\n" });
  const hints = relayDialHints(relay.ws);
  const device = { name: "studio", publicKey: KEY, addresses: [`${relay.ws}/v1/dial/${KEY}`] };
  const identity = generateIdentity();
  const dial = () => openDeviceLink(device, identity, AbortSignal.timeout(10_000), hints).then(() => assert.fail("it connected"), (error: unknown) => error as Error);
  const first = await dial();
  assert.match(first.message, /Expected 101 status code: 404\. The relay at http:\/\/127\.0\.0\.1:\d+ prints no version, .*: cd relay && npx wrangler@4\.151\.3 deploy\. /);
  assert.match((first.cause as Error).message, /Expected 101 status code: 404$/);
  const second = await dial();
  assert.match(second.message, /Expected 101 status code: 404$/);
  assert.deepEqual(relay.asked, { [`/v1/dial/${KEY}`]: 2, "/": 1 });
});

test("cns doctor NAME adds the advice, in its lines and its JSON, when the attempt through an old relay fails", async (t) => {
  const dir = await ownHome(t);
  const relay = fakeWorker(t, { page: "cns relay\n" });
  savePairedPeer("studio", { publicKey: KEY, addresses: [`${relay.ws}/v1/dial/${KEY}`], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["shell"] } });
  const run = async (json: boolean, hints = relayDialHints(relay.ws)) => {
    const printed: string[] = [];
    const [log, exitCode] = [console.log, process.exitCode];
    console.log = (...values: unknown[]) => { printed.push(values.join(" ")); };
    try { await doctorCommand("studio", { json, state: path.join(dir, "daemon.json") }, hints); }
    // doctor sets 5, as nothing answered: put back what the test runner had, which undefined does not.
    finally { console.log = log; process.exitCode = exitCode ?? 0; }
    return printed.join("\n");
  };
  const advice = redeployAdvice({ worker: "relay", url: relay.http, result: "older", version: null });
  const text = await run(false);
  assert.ok(text.includes(`/v1/dial/${KEY} [relay]: unreachable (`), text);
  assert.ok(text.includes(`\n  ${advice}`), text);
  assert.equal((JSON.parse(await run(true)) as { relayAdvice?: string }).relayAdvice, advice);
  // Once given in this process, it is not given again.
  const hints = relayDialHints(relay.ws);
  assert.ok((await run(false, hints)).includes(advice));
  assert.ok(!(await run(false, hints)).includes(advice));
});

/** cns doctor through the CLI, in a configuration directory of its own, with these variables. */
async function doctor(t: TestContext, env: Record<string, string>, args: string[] = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cns-workers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = launchCli(t, ["doctor", ...args, "--state", path.join(dir, "daemon.json")], { env: { ...process.env, CNS_CONFIG_DIR: dir, CNS_RELAY: "off", ...env } });
  const code = await run.exited;
  return { code, stdout: run.stdout, stderr: run.stderr };
}

test("cns doctor warns of an old gateway CNS_GATEWAY names, notes one it cannot reach and a custom relay, and keeps its exit status", { timeout: 30000 }, async (t) => {
  const plain = await doctor(t, {});
  assert.doesNotMatch(plain.stdout, /^Workers:|gateway/im);
  const gateway = fakeWorker(t, { page: "cns gateway 2.5.0\nAdd it as a custom connector.\n" });
  const old = await doctor(t, { CNS_GATEWAY: gateway.http });
  assert.equal(old.code, plain.code, old.stdout + old.stderr);
  assert.match(old.stdout, new RegExp(`\nWorkers:\n  gateway ${gateway.http}/: cns 2\\.5\\.0; this cns needs ${MIN_GATEWAY.replaceAll(".", "\\.")} or later\n`));
  assert.match(old.stdout, /\nWarning: The gateway at http:\/\/127\.0\.0\.1:\d+\/ runs cns 2\.5\.0, .*cd gateway && npx wrangler@4\.151\.3 deploy\. Then curl http:\/\/127\.0\.0\.1:\d+\/ should print cns gateway /);
  assert.deepEqual(gateway.asked, { "/": 1 });
  const unreachable = await doctor(t, { CNS_GATEWAY: `http://127.0.0.1:${await unusedPort("127.0.0.1")}`, CNS_RELAY: `ws://127.0.0.1:${await unusedPort("127.0.0.1")}` });
  assert.equal(unreachable.code, plain.code, unreachable.stdout + unreachable.stderr);
  assert.match(unreachable.stdout, /\nWorkers:\n  relay ws:\/\/127\.0\.0\.1:\d+: not checked \(CNS_RELAY names a relay other than the built-in one\)\n  gateway http:\/\/127\.0\.0\.1:\d+\/: not checked \(cannot reach it: /);
  assert.doesNotMatch(unreachable.stdout, /Warning: The (relay|gateway) at/);
  const json = await doctor(t, { CNS_GATEWAY: gateway.http }, ["--json"]);
  assert.equal(json.code, plain.code);
  const report = JSON.parse(json.stdout) as { workers: WorkerCheck[]; warnings: string[] };
  assert.deepEqual(report.workers, [{ worker: "gateway", url: `${gateway.http}/`, result: "older", version: "2.5.0" }]);
  assert.ok(report.warnings.some((warning) => warning.includes("cd gateway && npx wrangler@4.151.3 deploy")));
});
