import os from "node:os";
import { describeAuto, readAuto, setAuto, type DaemonFacts } from "../auto-upgrade.js";
import { printable } from "../errors.js";
import { reportedVersion } from "../version.js";
import { connectControl } from "./daemon.js";

export type AutoMode = "on" | "off" | "status";

/** What the daemon here says of itself, for whether it acts on the setting. */
async function daemonFacts(state?: string): Promise<DaemonFacts> {
  let control: Awaited<ReturnType<typeof connectControl>>;
  try { control = await connectControl(state); } catch { return { running: false }; }
  try {
    const status = await control.remote.status();
    const version = reportedVersion(status.version);
    return { running: true, ...version ? { version } : {}, ...status.executable ? { executable: printable(status.executable) } : {}, upgradesItself: status.upgradesItself === true };
  } catch { return { running: false }; } finally { control.close(); }
}

/**
 * `cns upgrade --auto on|off|status`, for this device alone: another one runs it through the shell
 * grant it gives this one, cns run DEVICE -- cns upgrade --auto on. The daemon reads the setting at
 * each look at the clock, within the hour, so nothing restarts. Returns the exit status.
 */
export async function autoUpgrade(mode: AutoMode, options: { state?: string } = {}): Promise<number> {
  const daemon = await daemonFacts(options.state);
  const here = `this device (${os.hostname()})`;
  if (mode === "status") {
    for (const line of describeAuto(readAuto(), daemon)) console.log(line);
    return 0;
  }
  const { settings, changed, retry } = setAuto(mode === "on");
  if (mode === "off") {
    console.log(changed
      ? `Auto-upgrade is now off for ${here}: its daemon no longer upgrades cns itself. cns upgrade --auto on turns it on again.`
      : `Auto-upgrade was already off for ${here}. cns upgrade --auto on turns it on.`);
    if (settings?.pending) console.log(`The upgrade to cns ${settings.pending.to} that is under way goes on: the daemon is restarting on it.`);
    return 0;
  }
  const lines = describeAuto(settings, daemon);
  // The first line says it is on; the rest what the daemon makes of it and when it checks.
  console.log(changed ? lines[0]!.replace(/^Auto-upgrade is on (.*) since [^:]*\d\d:\d\d:/, "Auto-upgrade is now on $1:") : lines[0]!.replace(/^Auto-upgrade is on /, "Auto-upgrade was already on "));
  if (retry) console.log(`The next check tries cns ${retry} again, which the daemon did not come back on after the last restart for it; restart.log beside its state file says why.`);
  for (const line of lines.slice(1)) console.log(line);
  return 0;
}
