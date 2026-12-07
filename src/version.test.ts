import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import manifest from "../package.json" with { type: "json" };
import { infoSchema } from "./commands/connect-device.js";
import { localShellInfo } from "./shell.js";
import { behindHint, CNS_VERSION, compareVersions, daemonDrift, describeVersion, reportedVersion, restartAdvice, restartFixes, sessionsHint, versionOrder, type RestartFacts, type RestartSides } from "./version.js";

test("this cns's version is package.json's, and its handshake reports it", () => {
  assert.equal(CNS_VERSION, manifest.version);
  assert.equal(localShellInfo().version, CNS_VERSION);
});

test("versions order by major, minor and patch, as numbers", () => {
  assert.ok(compareVersions("1.2.0", "1.10.0") < 0);
  assert.ok(compareVersions("2.0.0", "1.99.99") > 0);
  // A prerelease comes before its release, so a device on 2.9.0-rc.1 is behind 2.9.0.
  assert.ok(compareVersions("1.4.0-rc.1", "1.4.0") < 0);
  assert.ok(compareVersions("1.4.0", "1.4.0-rc.1") > 0);
  assert.ok(compareVersions("1.4.0-rc.1", "1.3.9") > 0);
  assert.equal(compareVersions("1.4.0-rc.1", "1.4.0-rc.2"), 0);
  assert.equal(compareVersions("1.4.0+abc", "1.4.0"), 0);
  assert.equal(versionOrder("2.9.0-rc.1", "2.9.0"), "older");
  assert.deepEqual(["1.3.0", "1.4.0", "1.5.0", undefined].map((other) => versionOrder(other, "1.4.0")), ["older", "same", "newer", "unknown"]);
});

test("only a version is taken from what another device reports", () => {
  for (const good of ["1.4.0", "10.0.12", "1.4.0-rc.1", "1.4.0+abc123"]) assert.equal(reportedVersion(good), good);
  for (const bad of [undefined, null, 140, "", "1.4", "v1.4.0", "1.4.0\u001b[2J", "1.4.0 ", `1.4.0-${"x".repeat(100)}`]) assert.equal(reportedVersion(bad), undefined, String(bad));
  assert.equal(describeVersion(undefined), "a cns too old to report its version");
});

test("a device's handshake is read with or without a version, and an odd one is dropped rather than refused", () => {
  const info = { platform: "linux", name: "linux", shell: "Bash", hostname: "studio", cwd: "/home/me", pid: 7 };
  assert.equal(infoSchema.parse({ ...info, version: "1.4.0" }).version, "1.4.0");
  // Releases before versions were reported send none; that must keep working.
  assert.equal(infoSchema.parse(info).version, undefined);
  assert.equal(infoSchema.parse({ ...info, version: "\u001b]0;pwned\u0007" }).version, undefined);
  assert.equal(infoSchema.parse({ ...info, version: { major: 1 } }).version, undefined);
  // The calls it answers that older releases do not: only names are kept, and none from an older release.
  assert.deepEqual(localShellInfo().features, ["hashFile", "renameFile", "moveFile", "broker"]);
  assert.equal(infoSchema.parse(info).features, undefined);
  assert.deepEqual(infoSchema.parse({ ...info, features: ["hashFile", 3, "\u001b]0;pwned\u0007", "renameFile"] }).features, ["hashFile", "renameFile"]);
  assert.equal(infoSchema.parse({ ...info, features: "hashFile" }).features, undefined);
});

const self = { version: "1.4.0", executable: "/opt/cns-1.4.0/cns" };
const drift = (daemon: { version?: string; executable?: string }) => daemonDrift({ daemon, self, advice: "ADVICE", which: "command -v cns" });

test("a daemon on this version gets no warning; an older, newer or silent one says what that means", () => {
  assert.equal(drift({ version: "1.4.0", executable: "/elsewhere/cns" }), undefined);
  assert.equal(drift({ version: "1.2.0", executable: "/opt/cns-1.2.0/cns" }),
    "The daemon runs cns 1.2.0 (/opt/cns-1.2.0/cns), but this cns is 1.4.0 (/opt/cns-1.4.0/cns), so paired devices and commands that use the daemon get the older one. ADVICE");
  assert.equal(drift({}),
    "The daemon runs a cns too old to report its version, but this cns is 1.4.0 (/opt/cns-1.4.0/cns), so paired devices and commands that use the daemon get the older one. ADVICE");
  // A newer daemon means this command is the stale one: an older cns earlier on PATH.
  assert.equal(drift({ version: "1.5.0", executable: "/opt/cns-1.5.0/cns" }),
    "The daemon runs cns 1.5.0 (/opt/cns-1.5.0/cns), newer than this cns 1.4.0 (/opt/cns-1.4.0/cns). An older cns may come first on PATH: command -v cns shows which one a shell runs.");
  // Whatever the daemon reports, a non-version is never printed.
  assert.match(drift({ version: "1.2.0\u001b[2J" })!, /^The daemon runs a cns too old to report its version,/);
});

test("the advice fits how the daemon runs", () => {
  const advice = (facts: Omit<RestartFacts, "platform">, platform: NodeJS.Platform = "linux") => restartAdvice({ ...facts, platform });
  const ends = "Restarting ends the named sessions it holds.";
  const table: Array<[string, Omit<RestartFacts, "platform">, string]> = [
    ["started by cns up", { service: false }, `Restart it: cns daemon restart. ${ends}`],
    ["too old to say how it runs", {}, `Restart it: cns daemon restart, or restart the service that runs it. ${ends}`],
    ["cns up --install's service, this executable", { service: true, installed: { kind: "systemd", managedByNix: false, runsThis: true } },
      `Restart it: cns daemon restart. ${ends}`],
    // mise installs each version under its own path, so a service installed by an older one keeps running it.
    ["cns up --install's service, another executable", { service: true, installed: { kind: "launchd", managedByNix: false, runsThis: false } },
      `Its service runs another executable: run cns up --install with this cns, which points the service here and restarts it. ${ends}`],
    // Home Manager names the new cns, but a running daemon, or a drop-in, can still be the old one.
    ["Home Manager's service, this executable", { installed: { kind: "systemd", managedByNix: true, runsThis: true } },
      `Home Manager's service already names this cns; restart it: cns daemon restart. ${ends} If it still runs the old one afterwards, systemctl --user cat cns shows what overrides it.`],
    ["Home Manager's service, another executable", { service: true, installed: { kind: "launchd", managedByNix: true, runsThis: false } },
      `Home Manager owns its service: switch to a configuration with this cns (home-manager switch), which restarts it. ${ends}`],
    // A drop-in that replaces ExecStart wins over the unit file, so it comes first whoever owns the unit.
    ["a drop-in runs another cns", { installed: { kind: "systemd", managedByNix: true, runsThis: true, overrides: ["/run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf"] } },
      "The drop-in /run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf replaces the service's command with another cns, so every restart brings that one back. " +
      "Run: rm '/run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf' && systemctl --user daemon-reload && cns daemon restart " +
      `(if it sets more than ExecStart, delete only the ExecStart lines instead of rm). ${ends}`],
    ["two drop-ins run another cns", { service: true, installed: { kind: "systemd", managedByNix: false, runsThis: false, overrides: ["/a.conf", "/b.conf"] } },
      "The drop-ins /a.conf, /b.conf replace the service's command with another cns, so every restart brings that one back. " +
      `Run: rm '/a.conf' '/b.conf' && systemctl --user daemon-reload && cns daemon restart (if they set more than ExecStart, delete only the ExecStart lines instead of rm). ${ends}`],
    // A drop-in deleted, or the unit edited, since systemd loaded them: a restart runs what it loaded before.
    ["systemd has not loaded the service's files as they are", { service: true, installed: { kind: "systemd", managedByNix: false, runsThis: true, overrides: [], reload: true } },
      `systemd has not loaded the service's files as they are now, so a restart runs the command it loaded before. Run: systemctl --user daemon-reload && cns daemon restart. ${ends}`],
    ["no drop-in runs another cns", { installed: { kind: "systemd", managedByNix: false, runsThis: true, overrides: [] } },
      `Restart it: cns daemon restart. ${ends}`],
    ["a service cns did not install", { service: true },
      `A service manager cns did not install runs it: update cns there and restart it, such as sudo systemctl restart cns for the NixOS module. ${ends}`],
  ];
  for (const [situation, facts, expected] of table) assert.equal(advice(facts), expected, situation);
  // Never rewrite a file Nix owns: cns up --install is not offered for one.
  for (const runsThis of [true, false]) {
    for (const kind of ["systemd", "launchd"] as const) assert.doesNotMatch(advice({ service: true, installed: { kind, managedByNix: true, runsThis } }), /cns up --install/);
  }
  assert.equal(advice({ service: true }, "darwin"), `A service manager cns did not install runs it: update cns there and restart it. ${ends}`);
  // Pasted, the rm line runs nothing and expands nothing but the paths it names, whatever their names hold.
  const hostile = "/run/user/1000/systemd/user/cns.service.d/x'; touch pwned; '$(id)`id`;*?.conf";
  const pasted = /Run: rm (.*) && systemctl/.exec(advice({ installed: { kind: "systemd", managedByNix: false, runsThis: true, overrides: [hostile] } }))![1]!;
  assert.equal(pasted, `'/run/user/1000/systemd/user/cns.service.d/x'\\''; touch pwned; '\\''$(id)\`id\`;*?.conf'`);
  if (process.platform !== "win32") {
    const words = spawnSync("sh", ["-c", `printf '%s\\n' ${pasted}`], { encoding: "utf8" });
    assert.deepEqual([words.status, words.stdout], [0, `${hostile}\n`]);
  }
  // A daemon whose sessions run in holders keeps them across the restart, so the advice does not warn of losing them.
  assert.equal(advice({ service: false, keepsSessions: true }), "Restart it: cns daemon restart.");
  assert.equal(advice({ installed: { kind: "systemd", managedByNix: true, runsThis: true }, keepsSessions: true }),
    "Home Manager's service already names this cns; restart it: cns daemon restart. If it still runs the old one afterwards, systemctl --user cat cns shows what overrides it.");
  // A daemon that says it does not keep them, under a systemd unit an older cns wrote: cns up --install writes the unit that keeps them.
  assert.equal(advice({ service: true, keepsSessions: false, installed: { kind: "systemd", managedByNix: false, runsThis: true } }),
    `Restart it: cns daemon restart. ${ends} Its systemd unit, from an older cns, stops them with the daemon: cns up --install writes it again, so that they keep running.`);
});

test("cns doctor --fix restarts only an older daemon that the restart puts on this cns, as itself, without ending a named session", () => {
  type Case = Omit<RestartFacts, "platform"> & { daemon?: Partial<RestartSides["daemon"]>; here?: Partial<RestartSides["here"]> };
  const fixes = ({ daemon, here, ...facts }: Case) => restartFixes({ keepsSessions: true, ...facts, platform: "linux" },
    { daemon: { version: "1.2.0", key: "KEY", relay: "wss://relay.example", ...daemon }, here: { version: "1.4.0", key: "KEY", relay: "wss://relay.example", ...here } });
  const systemd = { kind: "systemd" as const, managedByNix: false, runsThis: true };
  const table: Array<[string, Case, boolean]> = [
    ["started by cns up", { service: false }, true],
    ["cns up --install's service, this executable", { service: true, installed: systemd }, true],
    ["Home Manager's service, this executable", { service: true, installed: { ...systemd, managedByNix: true } }, true],
    ["started by cns up beside a service of this executable", { service: false, installed: { ...systemd, kind: "launchd" } }, true],
    ["sessions that end, but none runs", { service: false, keepsSessions: false, daemon: { sessions: [] } }, true],
    ["the relay off, there and here", { service: false, daemon: { relay: undefined }, here: { relay: undefined } }, true],
    // Left to a person: the restart would bring back the old cns, or could not start the daemon again.
    ["a service of another executable: cns up --install", { service: true, installed: { ...systemd, runsThis: false } }, false],
    ["a drop-in that pins another cns", { service: true, installed: { ...systemd, overrides: ["/run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf"] } }, false],
    ["systemd has not loaded the service's files as they are", { service: true, installed: { ...systemd, reload: true } }, false],
    ["a service manager cns did not install", { service: true }, false],
    ["too old to say how it runs", {}, false],
    // Left to a person: the restart would change what the device is, or where other devices find it.
    ["another identity than the file's", { service: false, here: { key: "OTHER" } }, false],
    ["no identity file: the restart would make a new one", { service: false, here: { key: undefined } }, false],
    ["a daemon too old to say its identity", { service: false, daemon: { key: undefined } }, false],
    ["the relay off here, on there: the device would leave it", { service: false, here: { relay: undefined } }, false],
    ["the relay on here, off there", { service: false, daemon: { relay: undefined } }, false],
    ["another relay", { service: false, here: { relay: "wss://elsewhere.example" } }, false],
    // Left to a person: named sessions would end, or might.
    ["named sessions that would end", { service: false, keepsSessions: false, daemon: { sessions: ["agent-1"] } }, false],
    ["too old to say what would end", { service: false, keepsSessions: false }, false],
    // Never a downgrade, and nothing to do for a daemon on this cns.
    ["a newer daemon", { service: false, daemon: { version: "1.5.0" } }, false],
    ["a daemon on this cns", { service: false, daemon: { version: "1.4.0" } }, false],
    ["a daemon too old to report its version", { service: false, daemon: { version: undefined } }, false],
  ];
  for (const [situation, facts, expected] of table) assert.equal(fixes(facts), expected, situation);
});

test("a daemon that does not keep its named sessions says why, and what would keep them", () => {
  const hint = (facts: Omit<Parameters<typeof sessionsHint>[0], "platform">, platform: NodeJS.Platform = "linux") => sessionsHint({ ...facts, platform });
  const systemd = { kind: "systemd" as const, managedByNix: false };
  assert.equal(hint({ service: true, keepsSessions: false, installed: systemd }), "Its systemd unit, from an older cns, stops them with the daemon: cns up --install writes it again, so that they keep running.");
  assert.equal(hint({ service: true, keepsSessions: false, installed: { ...systemd, managedByNix: true } }),
    "Its systemd unit, from an older Home Manager configuration, stops them with the daemon: switching to one with this cns (home-manager switch) keeps them running.");
  assert.equal(hint({ service: true, keepsSessions: false }), "Its service stops them with the daemon: a unit with KillMode=process, as the NixOS module of this cns has, keeps them running.");
  assert.equal(hint({ service: true, keepsSessions: false, longSocketPaths: true, installed: systemd }),
    "Their sockets' paths would be too long for them to outlive it: a shorter --state path keeps them running.");
  // Nothing to say for a daemon that keeps them, one too old to say, one cns up started, or on Windows.
  for (const facts of [{ keepsSessions: true, service: true, installed: systemd }, { service: true, installed: systemd }, { keepsSessions: false, service: false }]) assert.equal(hint(facts), undefined);
  assert.equal(hint({ service: true, keepsSessions: false }, "win32"), undefined);
});

test("cns peers names the devices behind the latest release when it is known, else behind this cns, and never fails without it", () => {
  const online = [{ name: "studio", version: "2.8.0" }, { name: "nas", version: "2.9.0" }, { name: "old" }];
  assert.deepEqual(behindHint(online, "2.9.0", "2.8.0"), [
    "Older cns than the latest release, 2.9.0: studio (2.8.0), old (too old to report its version). cns upgrade --all upgrades them; add --dry-run to see how first.",
    "This device runs cns 2.8.0, older than the latest release, 2.9.0.",
  ]);
  // Offline, or GitHub did not answer: compared with this cns alone.
  assert.deepEqual(behindHint(online, undefined, "2.8.0"), ["Older cns than this device's 2.8.0: old (too old to report its version). cns upgrade old upgrades it; add --dry-run to see how first."]);
  // A release older than this cns, as for a build from source, changes nothing.
  assert.deepEqual(behindHint([{ name: "studio", version: "2.9.0" }], "2.8.0", "2.9.0"), []);
  assert.deepEqual(behindHint([], "2.9.0", "2.9.0"), []);
});
