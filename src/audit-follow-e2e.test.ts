import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { readAuditLog } from "./audit.js";
import { cliInvocation, launchCli, testDevices } from "./test-support.js";

/** One command line for the device's shell that runs this cns with `args`: Bash, or PowerShell on Windows. */
function shellCommand(args: string[]): string {
  const { file, args: rest } = cliInvocation(args);
  const words = [file, ...rest].map((word) => `'${word.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`);
  return process.platform === "win32" ? `& ${words.join(" ")}` : words.join(" ");
}

test("cns run DEVICE -- cns audit --follow shows what devices do there as they do it, and ends there when the run is cancelled", { timeout: 90000 }, async (t) => {
  const devices = await testDevices(t, "cns-audit-follow-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop);
  const follow = launchCli(t, ["run", "studio", "--", shellCommand(["audit", "--follow"])], { env: laptop.env });
  follow.child.stdin.end();
  // Its own command's line, as the daemon there wrote it before the command read the log.
  await follow.waitFor("'audit' '--follow'");
  const ran = await devices.cli(laptop, ["run", "studio", "--", "echo followed"]);
  assert.equal(ran.code, 0, ran.output);
  await follow.waitFor("echo followed\n");
  await follow.waitFor("exited 0");
  assert.match(follow.stdout, /laptop +run +started +echo followed\n(.*\n)*.* laptop +run +exited 0 after \d+s +echo followed\n/);

  // Cancelled, as with Ctrl-C: the daemon there kills the command. It records the command's end
  // only once its output has closed, which the follow holds open until it has gone.
  const ended = async (count: number) => {
    const ends = () => readAuditLog(path.join(studio.dir, "audit.log")).filter((entry) => entry.target.includes("'--follow'") && entry.phase === undefined).length;
    for (const deadline = Date.now() + 15_000; ends() < count; await new Promise((resolve) => setTimeout(resolve, 50))) {
      if (Date.now() > deadline) assert.fail("The follow on studio did not end.");
    }
  };
  follow.child.kill("SIGINT");
  await follow.exited;
  await ended(1);

  // What reads cns run's output goes away, as under | head: the next entry ends the run, and the follow there with it.
  const headed = launchCli(t, ["run", "studio", "--", shellCommand(["audit", "--follow"])], { env: laptop.env });
  headed.child.stdin.end();
  await headed.waitFor("TARGET\n");
  headed.child.stdout.destroy();
  assert.equal((await devices.cli(laptop, ["run", "studio", "--", "echo unread"])).code, 0);
  assert.equal(await headed.exited, 141);
  await ended(2);
});
