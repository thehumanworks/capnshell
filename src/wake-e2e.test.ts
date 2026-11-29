import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { savePairedPeer, type LanCard, type Permission } from "./peers.js";
import { testDevices, unusedPort, type TestDevice } from "./test-support.js";

const posix = process.platform !== "win32";

/**
 * cns run to a device that sleeps: laptop knows, from its records, that studio's card and nas's are
 * on one network, and nas lets laptop run commands. nas's `cns` is a stand-in that notes the cns
 * wake --mac it was asked to run, and the test then starts studio's daemon, as the packet would.
 */
test("cns run wakes a device that does not answer through a paired device on its network, then runs the command; --no-wake does not", { skip: !posix, timeout: 90_000 }, async (t) => {
  const devices = await testDevices(t, "cns-wake-e2e-");
  const bin = path.join(devices.root, "nas-bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "cns"), "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$HOME/woke\"\n");
  await chmod(path.join(bin, "cns"), 0o755);
  const off = { CNS_RELAY: "off" };
  const laptop = await devices.device("laptop", off);
  const nas = await devices.device("nas", { ...off, PATH: `${bin}:${process.env.PATH}` });
  const studio = await devices.device("studio", off);
  const keys = new Map<TestDevice, string>();
  for (const one of [laptop, nas, studio]) keys.set(one, JSON.parse((await devices.cli(one, ["identity", "--json"])).stdout).publicKey);
  const ports = { nas: await devices.up(nas), studio: await unusedPort("127.0.0.1") };
  const save = (on: TestDevice, other: TestDevice, record: { addresses?: string[]; incoming?: Permission[]; outgoing?: Permission[]; lan?: LanCard[] }) => {
    process.env.CNS_CONFIG_DIR = on.dir;
    try {
      savePairedPeer(other.name, {
        publicKey: keys.get(other)!, addresses: record.addresses ?? [], pairedAt: new Date().toISOString(),
        grants: { incoming: record.incoming ?? [], outgoing: record.outgoing ?? [] }, ...record.lan ? { lan: record.lan } : {},
      });
    } finally { delete process.env.CNS_CONFIG_DIR; }
  };
  // A network no test machine is on, so that laptop never sends a packet itself.
  save(laptop, nas, { addresses: [`ws://127.0.0.1:${ports.nas}`], outgoing: ["shell"], lan: [{ mac: "00:11:32:aa:bb:cc", cidr: "198.18.77.10/24" }] });
  save(laptop, studio, { addresses: [`ws://127.0.0.1:${ports.studio}`], outgoing: ["shell"], lan: [{ mac: "3c:22:fb:12:34:56", cidr: "198.18.77.23/24" }] });
  save(nas, laptop, { incoming: ["shell"] });
  save(studio, laptop, { incoming: ["shell"] });
  const woke = path.join(nas.dir, "woke");

  const skipped = await devices.cli(laptop, ["run", "studio", "--no-wake", "--", "echo hi"]);
  assert.equal(skipped.code, 1, skipped.output);
  assert.equal(skipped.stdout, "");
  assert.match(skipped.stderr, /^Cannot connect to studio: /);
  assert.doesNotMatch(skipped.stderr, /waking/);
  assert.equal(existsSync(woke), false);

  // studio wakes once nas has been asked to send the packet; a run that never asks stops the watch.
  let running = true;
  const woken = (async () => {
    while (running && !existsSync(woke)) await new Promise((resolve) => setTimeout(resolve, 100));
    if (existsSync(woke)) await devices.up(studio, ports.studio);
  })();
  const ran = await devices.cli(laptop, ["run", "studio", "--", "echo hi"]);
  running = false;
  await woken;
  assert.equal(ran.code, 0, ran.output);
  // The command's output alone on stdout, as a script reads it.
  assert.equal(ran.stdout, "hi\n");
  const lines = ran.stderr.trimEnd().split("\n");
  assert.equal(lines[0], "cns: studio is not answering; waking it through nas and waiting up to 30 s (--no-wake skips this)");
  assert.match(lines[1] ?? "", /^cns: studio is awake: it answered \d+ s after the wake packet$/);
  assert.equal(lines.length, 2, ran.stderr);
  assert.equal(await readFile(woke, "utf8"), "wake --mac 3c:22:fb:12:34:56 --address 198.18.77.23\n");
});
