import os from "node:os";
import { allPrivate } from "../addresses.js";
import { AuthError } from "../auth.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { ensureIdentity, fingerprint, identityPath } from "../identity.js";
import {
  ALREADY_USED, DECLINED_ONE_OFF, decodeOneOff, DEFAULT_ONE_OFF_MS, MAX_ONE_OFF_MS, ONE_OFF_ENDED, ONE_OFF_PREFIX,
  type Asked, type OneOffApi, type Ran,
} from "../one-off.js";
import { suggestedName, type Invite } from "../pairing.js";
import { hostCode, MAX_WRONG_CODES, oneOffForCode, PairingCodeError, parseCode, type HostedCode } from "../pairing-code.js";
import { RefusingShell } from "../refusing-shell.js";
import { isRelayAddress } from "../relay-hub.js";
import { builtInRelay } from "../relay-config.js";
import { connectFirst, rpcSession, type SecureChannel } from "../secure.js";
import { describeExit } from "../session-text.js";
import { plain } from "../terminal.js";
import type { ExecResult } from "../shell.js";
import type { ControlConnection } from "./daemon.js";
import { commandExitCode, StdinSource, StdioSink } from "./one-shot.js";
import { pairedDaemon, prompter, type Prompt } from "./pairing-cli.js";

/**
 * `cns serve` and `cns run CODE -- COMMAND`: one command from a device that is not paired with
 * this one, by a code that works once (one-off.ts, ADR 0024).
 */

export interface ServeOptions { expires?: string; long?: boolean; yes?: boolean; state?: string }

/** What the other device sees when the code no longer opens anything at the serving device. */
const NO_LONGER_WORKS = "The code no longer works: it was used, it expired, or cns serve stopped on the other device. Run cns serve there for a new code.";

/** What cns serve shows its person before asking: who asks, by the name it gave itself and its fingerprint, and the command. */
export function describeAsked({ fingerprint: print, request }: Asked): string {
  return [
    `\n${request.name} (fingerprint ${print}) asks to run this command as your user:`,
    ...request.command.split("\n").map((line) => `  ${strictlyPrintable(line)}`),
    `  in ${request.cwd === undefined ? "your home folder" : strictlyPrintable(request.cwd)}${request.timeoutMs ? `, for at most ${request.timeoutMs} ms` : ""}`,
    "  The name is what that device calls itself; only the fingerprint shows which device it is.",
  ].join("\n");
}

/** cns serve: show a one-off code, wait for one device to use it, and run its command once allowed. */
export async function serve(options: ServeOptions): Promise<void> {
  const minutes = options.expires === undefined ? DEFAULT_ONE_OFF_MS / 60_000 : Number(options.expires);
  if (!(minutes > 0 && minutes * 60_000 <= MAX_ONE_OFF_MS)) throw new Error(`--expires takes minutes, up to ${MAX_ONE_OFF_MS / 60_000}.`);
  let prompt: Prompt | undefined;
  let control: ControlConnection | undefined;
  let hosted: HostedCode | undefined;
  try {
    // Checked before a code exists, so a code is never shown that nobody here could allow.
    prompt = prompter(options.yes, "cns serve asks before it runs the command, on a terminal. Pass --yes to run it without asking.");
    ({ control } = await pairedDaemon(options));
    const created = await control.remote.oneOff(minutes * 60_000) as { id: string; text: string; expiresAt: number };
    const expiry = `${minutes} minute${minutes === 1 ? "" : "s"}`;
    // A short code to type on the other device, unless --long asks for the whole code or there is no relay to exchange it.
    const relay = builtInRelay();
    if (!options.long && relay) {
      try { hosted = await hostCode(relay, created.text, { wrong: (tries) => console.error(`A device typed a wrong code (${tries} of ${MAX_WRONG_CODES} tries).`) }); }
      catch (error) { console.error(`Cannot get a short code from the relay (${errorMessage(error)}), so here is the whole code to paste instead.`); }
    }
    const printWhole = () => {
      console.log(`Code: ${created.text}`);
      // A code that only names private addresses reaches nothing beyond this network; say so now, not after it expires unused.
      const addresses = decodeOneOff(created.text).addresses;
      if (!addresses.some(isRelayAddress) && allPrivate(addresses)) console.error(`This code lists only private addresses (${addresses.join(", ") || "none"}). A device on another network cannot reach them: the relay is off (CNS_RELAY=off).`);
      console.error(`On the other device, run: cns run '${created.text}' -- COMMAND`);
    };
    if (hosted) {
      console.log(`Code: ${hosted.code}`);
      console.error(`On the other device, run: cns run ${hosted.code} -- COMMAND`);
    } else {
      printWhole();
    }
    console.error(`Waiting for it (the code works once and expires in ${expiry})...`);
    const asked = Promise.resolve(control.remote.awaitOneOff(created.id) as Promise<Asked>);
    asked.catch(() => {});
    // Three wrong codes end it; a room the relay lost leaves the whole code, which still works.
    const codeFailed = new Promise<never>((_resolve, reject) => {
      hosted?.delivered.catch((error: unknown) => {
        if (error instanceof PairingCodeError && error.code === "wrong") { reject(error); return; }
        console.error(`${errorMessage(error)} Paste this whole code on the other device instead:`);
        printWhole();
      });
    });
    let request: Asked;
    try { request = await Promise.race([asked, codeFailed]); }
    catch (error) {
      process.exitCode = 3;
      throw error;
    } finally { hosted?.close(); }
    console.error(describeAsked(request));
    const allow = await prompt.confirm("Run it?", false);
    let ran: Ran | undefined;
    try { ran = await control.remote.decideOneOff(created.id, allow) as Ran | undefined; }
    catch (error) {
      process.exitCode = 3;
      throw error;
    }
    if (!ran) {
      console.log("Not run.");
      process.exitCode = 3;
      return;
    }
    console.log(`Ran it for ${request.request.name}: ${describeExit(ran)}, after ${(ran.elapsedMs / 1000).toFixed(1)} s.`);
  } finally {
    hosted?.close();
    prompt?.close();
    control?.close();
  }
}

export interface CodeRunConfig {
  /** A short code as cns serve shows it, or a whole cnsrun1: code. */
  code: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Forward this process's stdin when it is not a terminal, as cns run does. */
  stdin: boolean;
}

/** The whole code behind what was typed: as typed, or exchanged through the relay for a short code. */
async function wholeCode(code: string): Promise<Invite> {
  let text = code;
  if (!code.startsWith(ONE_OFF_PREFIX)) {
    const relay = builtInRelay();
    if (!relay) throw Object.assign(new Error("Short codes go through the relay, which is off here (CNS_RELAY=off). Run cns serve --long on the other device and paste its whole code here."), { exitCode: 1 });
    try { text = await oneOffForCode(relay, parseCode(code, "run")); }
    catch (error) { throw Object.assign(error as Error, { exitCode: error instanceof PairingCodeError && (error.code === "relay" || error.code === "busy") ? 1 : 3 }); }
  }
  try { return decodeOneOff(text); }
  catch (error) { throw Object.assign(error as Error, { exitCode: 3 }); }
}

/** cns run CODE -- COMMAND: run one command on the device showing a one-off code, and return its exit status. */
export async function runByCode(config: CodeRunConfig): Promise<number> {
  let ticket: Invite;
  try { ticket = await wholeCode(config.code); }
  catch (error) {
    process.exitCode = (error as { exitCode?: number }).exitCode ?? 1;
    throw error;
  }
  const { identity, created } = ensureIdentity();
  if (created) console.error(`Created this device's identity at ${identityPath()}. Keep the file private.`);
  const device = `${ticket.name ?? "the other device"} (fingerprint ${fingerprint(ticket.key)})`;
  let channel: SecureChannel;
  try { ({ channel } = await connectFirst(ticket.addresses, identity, { expect: ticket.key, invite: { id: ticket.id, secret: ticket.secret } })); }
  catch (error) {
    if (!(error instanceof AuthError)) throw new Error(`Cannot reach ${device}: ${errorMessage(error)}. Check that cns serve still waits there.`, { cause: error });
    process.exitCode = error.code === "closed" ? 1 : 3;
    if (error.code === "refused" || error.code === "invalid-proof") throw new Error(NO_LONGER_WORKS, { cause: error });
    if (error.code === "identity-changed") throw new Error("Another device answered at the code's addresses, so nothing was sent. Run cns serve on the other device for a new code.", { cause: error });
    throw error;
  }
  const remote = rpcSession<OneOffApi>(channel, new RefusingShell());
  if (process.stderr.isTTY) console.error(`[cns: connected to ${device}; the command runs once cns serve there allows it]`);
  // As cns run: piped or redirected input reaches the command, a terminal's does not.
  const input = config.stdin && !process.stdin.isTTY ? new StdinSource() : undefined;
  const sink = new StdioSink();
  try {
    const request = {
      name: suggestedName(os.hostname()), command: config.command,
      ...config.cwd === undefined ? {} : { cwd: config.cwd }, ...config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs },
    };
    const result = await plain(remote.run(request, sink, input) as unknown as Promise<ExecResult>);
    if (result.timedOut) console.error("cns: command timed out");
    return commandExitCode(result);
  } catch (error) {
    // The status a local command gets when its reader goes away: 128 + SIGPIPE.
    if (sink.broken) return 141;
    const message = errorMessage(error);
    if (message.includes(DECLINED_ONE_OFF)) { process.exitCode = 4; throw new Error(DECLINED_ONE_OFF, { cause: error }); }
    if (message.includes(ALREADY_USED)) { process.exitCode = 3; throw new Error(ALREADY_USED, { cause: error }); }
    const ended = Object.values(ONE_OFF_ENDED).find((why) => message.includes(why));
    if (ended) { process.exitCode = 3; throw new Error(message.slice(message.indexOf(ended)), { cause: error }); }
    throw error;
  } finally {
    input?.close();
    remote[Symbol.dispose]();
    channel.close("Done");
  }
}
