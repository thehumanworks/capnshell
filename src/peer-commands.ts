import { isIP } from "node:net";
import { z } from "zod";
import { Command, commandLine, describe, handler, hidden, HelpWanted, list, operand, operands, optionalOperand, runSync, silent, text, toggle, type AnyCommand, type Invocation, type MissingValue } from "./cli-kit.js";
import { parseRoute } from "./broker.js";
import type { CopyRequest } from "./commands/copy.js";
import { MAX_KEYS } from "./keys.js";
import {
  deviceAndRest, endpointUrl, isLoopback, oneDevice, parseAt, severalDevices, splitRemote,
  type DaemonConfig, type ExpectedPeer, type McpConfig, type PeerConfig, type PeerRole, type SessionCommand, type SessionsEverywhereConfig,
} from "./options.js";
import { peerFileExists } from "./peer-files.js";
import { getPeer, resolvePeer } from "./peers.js";
import { strictlyPrintable } from "./errors.js";
import { pasteWord } from "./paste.js";
import { looksLikeOneOffCode } from "./one-off.js";
import type { CodeRunConfig } from "./commands/one-off-cli.js";
import { MAX_SCREEN_HISTORY, MAX_TIMEOUT_MS, sessionNameSchema } from "./shell.js";
import { parseSwitchKey } from "./switcher.js";
import { MAX_PEEK_LINES, PEEK_LINES, WATCH_MS } from "./session-peek.js";

/**
 * The commands that reach a paired device (run, shell, cp, open, sessions, keys, screen, kill),
 * cns daemon and cns mcp: their options and operands, and what each makes of them (options.ts).
 */

const portSchema = (name = "--port") => z.string().regex(/^\d+$/, `${name} requires an integer.`)
  .transform(Number).pipe(z.int().min(1).max(65535));
const bindSchema = (name = "--bind") => z.string().refine((value) => isIP(value) !== 0,
  `${name} requires a numeric IPv4 or IPv6 interface address.`);
const dimensionSchema = (name: string) => z.string().regex(/^\d+$/, `${name} requires an integer.`)
  .transform(Number).pipe(z.int().min(1).max(1000));
const daemonOptionsSchema = z.strictObject({
  bind: bindSchema(),
  port: portSchema(),
  service: z.boolean().default(false),
  supervise: z.boolean().default(false),
  state: z.string().min(1),
});
/** A peer command's options as typed: each undefined when it was not given. */
type PeerFlags = z.input<typeof peerOptionsSchema>;
/** How a command's action is made: cli-program adds what every cns command does first. */
export type Act = typeof handler;
const peerOptionsSchema = z.strictObject({
  cwd: z.string().min(1).optional(),
  timeout: z.string().regex(/^\d+$/, "--timeout requires an integer.").transform(Number)
    .pipe(z.int().min(0).max(MAX_TIMEOUT_MS)).optional(),
  cols: dimensionSchema("--cols").optional(),
  rows: dimensionSchema("--rows").optional(),
  term: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, "--term requires a terminfo name.").optional(),
  screen: z.boolean().optional(),
  history: z.string().regex(/^\d+$/, "--history requires an integer.").transform(Number)
    .pipe(z.int().min(0).max(MAX_SCREEN_HISTORY)).optional(),
  name: sessionNameSchema.optional(),
  attach: sessionNameSchema.optional(),
  detached: z.boolean().optional(),
  session: sessionNameSchema.optional(),
  device: z.string().min(1).optional(),
  command: z.string().optional(),
  secret: z.array(z.string()).optional(),
  env: z.array(z.string()).optional(),
  envFile: z.array(z.string()).optional(),
  broker: z.array(z.string()).optional(),
  key: z.string().optional(),
  kittyKeys: z.boolean().optional(),
  literal: z.boolean().optional(),
  until: z.string().min(1, "--until requires text.").max(4096).optional(),
  json: z.boolean().optional(),
  noStdin: z.boolean().optional(),
  all: z.boolean().optional(),
  recursive: z.boolean().optional(),
  noTargetDirectory: z.boolean().optional(),
  whenOnline: z.boolean().optional(),
  at: z.string().optional(),
  noWake: z.boolean().optional(),
});


/** --no-wake, for cns run, shell, cp and forward. */
export const noWakeFlag = toggle("no-wake", "z", "When the device does not answer, do not wake it as cns wake would and wait up to 30 s for it");
/** -D, --device: the device a command reaches, given as an option in place of its DEVICE argument. */
export const deviceFlag = (description = "The paired device, in place of the DEVICE argument") => text("device", "D", "name", description);
/** -S, --state: the local daemon's state file. */
export const stateFlag = (description = "Local daemon state file") => text("state", "S", "path", description);
/**
 * What cns says when --device, --session or --secret, which name what a command reaches or reads,
 * come without a value: the delimiter after them is never taken as a name.
 */
export const missingValue: MissingValue = (option) => ({
  device: "error: --device needs a paired device's name: --device NAME.",
  session: "error: --session needs a session's name: --session NAME.",
  secret: "error: --secret needs a secret's name: --secret NAME, or --secret MESH:NAME.",
  env: "error: --env needs VAR=VALUE: --env GH_TOKEN=cns://home/GITHUB_PAT, or --env LOG_LEVEL=debug.",
  "env-file": "error: --env-file needs a file: --env-file .env.tpl.",
  broker: "error: --broker needs a route: --broker 'NAME=https://HOST/BASE,bearer=cns://MESH/SECRET'.",
} as Record<string, string>)[option];

/** A command's options, for `device`; without one, for the device that runs the session named, once it is found. */
function resolveOptions(role: PeerRole, flags: PeerFlags, device: string, several?: boolean): PeerConfig;
function resolveOptions(role: PeerRole, flags: PeerFlags, device: string | undefined, several?: boolean): PeerConfig | Omit<SessionCommand, "argv">;
function resolveOptions(role: PeerRole, flags: PeerFlags, device: string | undefined, several = false): PeerConfig | Omit<SessionCommand, "argv"> {
  // CNS_CWD stands in for --cwd, for the commands that take it.
  const fromEnvironment = (role === "run" || role === "shell") && flags.cwd === undefined && process.env.CNS_CWD !== undefined ? { cwd: process.env.CNS_CWD } : {};
  const { cwd, timeout, cols, rows, term, screen, history, name, attach, detached, session, secret, env, envFile, broker, key, kittyKeys, literal, until, json, noStdin, whenOnline, at, noWake } = peerOptionsSchema.parse({ ...flags, ...fromEnvironment });
  const queued = whenOnline || at !== undefined;
  // When it should be run instead: once the device, or each of several (the first is `device`), is online.
  const online = several ? "the devices are online (cns peers shows them)" : `${device} is online (cns peers shows it)`;
  // The broker's keys stay here, so this cns run must last as long as the command.
  if (queued && broker?.length) throw new Error(`--broker does not go with --when-online or --at: the keys stay on this device, which answers the command's requests for as long as cns run runs. Run it once ${online}.`);
  // A queued command waits on this device's disk, where no secret's value goes. Refused before
  // anything else, so that nothing about the device changes the answer.
  const valued = secret?.length ? "--secret" : env?.length ? "--env" : envFile?.length ? "--env-file" : undefined;
  if (queued && valued) {
    throw new Error(`${valued} does not go with --when-online or --at: a queued command is kept on this device's disk until it runs, and cns never writes a secret's value there. Run it with ${valued} once ${online}.`);
  }
  const expect = device === undefined ? undefined : resolvePeer(device);
  // The options typed on the command line, as each is written: not what CNS_CWD stands in for.
  const given = (options: Array<keyof PeerFlags>) => options.filter((option) => flags[option] !== undefined).map((option) => option === "envFile" ? "env-file" : option);
  // The key cns ui switches with is the key cns shell detaches with; only cns shell can do without one.
  const detach = role === "shell" ? key ?? process.env.CNS_KEY : undefined;
  if (role === "shell") {
    if (history !== undefined && !screen) throw new Error("--history requires --screen.");
    if (name !== undefined && attach !== undefined) throw new Error("Use either --name to start a session or --attach to join one, not both.");
    if ((name !== undefined || attach !== undefined) && screen) throw new Error("--screen applies to unnamed sessions and to -d; use cns screen DEVICE NAME for a named one.");
    if (detached && history !== undefined) throw new Error("-d --screen prints everything from the line the command is typed on, so --history does not go with -d.");
    // The program and its settings were chosen when the session started.
    const fixed = given(["cwd", "timeout", "term", "secret", "env", "envFile"]);
    if (attach !== undefined && fixed.length) throw new Error(`--attach cannot change --${fixed[0]}; it was set when the session started.`);
    if (session !== undefined && !detached) throw new Error(`--session names the session -d runs a command in: cns shell ${device ?? "DEVICE"} -d --session ${session} -- command. To join a session, use --attach ${session}.`);
    // -d returns at once: nothing is shown here, so nothing that starts, joins or shows a session another way goes with it.
    const other = detached ? given(["name", "attach", "key", "kittyKeys"])[0] : undefined;
    if (other !== undefined) throw new Error(`-d runs a command in a session and returns; it does not go with --${other === "kittyKeys" ? "kitty-keys" : other}.${other === "name" ? " Name its session with --session." : ""}`);
  }
  if (role === "screen" && timeout !== undefined && until === undefined) throw new Error("--timeout requires --until.");
  return {
    role, expect, cwd, timeoutMs: timeout,
    cols, rows, term, screen: screen || role === "screen" ? { history: history ?? 0 } : undefined,
    name: name ?? attach ?? session, attach: attach !== undefined, literal, until, json, ...role === "run" ? { stdin: !noStdin } : {},
    ...queued ? { queue: at === undefined ? {} : { at: parseAt(at) } } : {},
    ...detached ? { detached: true, startOnly: given(["cwd", "timeout", "term", "cols", "rows", "secret", "env", "envFile"]) } : {},
    ...secret?.length ? { secrets: secret } : {},
    ...env?.length || envFile?.length ? { bindings: { ...env?.length ? { env } : {}, ...envFile?.length ? { envFile } : {} } } : {},
    ...broker?.length ? { broker: broker.map(parseRoute) } : {},
    // The device is woken unless --no-wake, by the commands that take it.
    ...(role === "run" || role === "shell" || role === "cp") && !noWake ? { wake: true } : {},
    ...detach === undefined ? {} : { detachKey: /^none$/i.test(detach.trim()) ? null : parseSwitchKey(detach) },
    ...role === "shell" && (kittyKeys ?? /^(1|true|yes|on)$/i.test(process.env.CNS_KITTY_KEYS?.trim() ?? "")) ? { kittyKeys: true } : {},
  };
}

const CP_FIND_HELP = "With --find, the source is a file's name, part of it, or a glob, as cns find takes it: every\npaired device that grants files is searched as cns find searches it, and the one file found is\ncopied to the destination, a path here, as cns cp DEVICE:PATH DEST copies it; stderr says which.\nWhen several match they are listed, numbered: at a terminal cns asks which (Ctrl-C exits 130),\nand otherwise copies none, prints the cns cp for each and exits 1. --newest copies the newest,\nunless the two newest have the same time. A device that did not answer, or was cut short, is\nnamed on stderr; one that does not grant files, only when nothing is found.";
const OPEN_FIND_HELP = "With --find, FILE is a file's name, part of it, or a glob, as cns find takes it: every paired\ndevice that grants files is searched as cns find searches it, and the one file found is opened as\ncns open DEVICE:PATH opens it; stderr says which. When several match they are listed, numbered:\nat a terminal cns asks which (Ctrl-C exits 130), and otherwise opens none, prints the cns open for\neach and exits 1. --newest opens the newest, unless the two newest have the same time. Files of a\ntype cns open does not open are left out first, and said. A device that did not answer, or was\ncut short, is named on stderr; one that does not grant files, only when nothing is found.";
const NAMED_SESSIONS = "Named sessions run on the device in processes of their own: they survive this command, reconnects\nand restarts of its daemon, and end when they are killed, their program exits, --timeout passes or\nthe device reboots (on Windows, also when its daemon stops). A session whose program has ended\nkeeps its final screen for an hour, or until a new session needs its place. Start one with\ncns shell DEVICE --name NAME.";
const RUN_HELP = "Everything after -- is the command, in the remote shell's syntax. Several words are joined\nwith spaces, as ssh does; quote what your local shell would otherwise expand, such as $HOME,\nglobs, pipes and ;. One quoted string reaches the remote shell unchanged.\n--secret NAME sets a mesh secret this device reads as the command's variable NAME; MESH:NAME says\nwhich mesh when two hold the name. The value crosses the encrypted link beside the command, never\nin it, and the device needs cns 2.0.0 or later. See cns secret --help.\n--env VAR=VALUE and --env-file FILE (VAR=VALUE lines, read here) set the command's variables: a\nliteral, or cns://MESH/NAME for a mesh secret this device reads, under any name. Each reference is\nresolved here before anything connects; one that does not stops the run with exit status 2. --env\nwins over --env-file, and both over --secret. See cns secret run --help.\nThis device conceals the secrets it sends in what the command prints: a value of 4 bytes or more,\nor its URL-encoded or base64 forms, shows as <concealed by cns>. A variable whose last binding is a\nliteral, such as --env LOG_LEVEL=debug, is shown as printed.\n--broker NAME=https://HOST/BASE,bearer=cns://MESH/SECRET lets the command call that API with a key\nthat never leaves this device. The command gets SECRET=cns_ph_..., a placeholder for this run, and\nNAME_BASE_URL=http://127.0.0.1:PORT/NAME, a listener on the device that lets in only the command's\nown processes. This device checks each request: the placeholder in Authorization: Bearer, a method\nmethod= allows (default GET, HEAD, POST, PUT, PATCH, DELETE) and a path under a prefix= (default\nall below BASE), without .., . or //. It then sends it to HOST with the key in place of the\nplaceholder, and masks the key in the reply. Redirects and compressed replies are refused; the URL\nand the placeholder end with the command. Give --broker again for more routes. The device needs cns\n2.40.0 or later, on macOS or Linux. See the README, Brokering a key.\nWith several devices, studio,nas or --all for every paired device, the command runs on each at\nonce, 8 at a time, each within what it grants this one. Each line of output starts with its device's\nname, on the stream it came from; then a line per device on stderr says how it ended: exited N,\nrefused, unreachable or failed. Exit 0 when the command exited 0 on every device, else 1. Input is\nnot forwarded: each command's stdin is closed, as with -n.\n--when-online and --at hand the command to this device's daemon (cns up) and return at once with\nits ID: the daemon runs it once its link to the device is up, and not before --at, as the device's\ngrants are then. --at takes HH:MM, the next time this clock shows it, or YYYY-MM-DDTHH:MM, local\ntime. cns queue lists queued commands and how each ended, with the last 64 KiB of its output;\ncns queue cancel ID cancels one. --secret, --env, --env-file and piped input do not go with them:\nnothing secret is kept on disk. With several devices, or --all, it is queued once for each device as\none job, and the job's ID (j and 7 more characters) is printed: for all of them, or for none when a\ndevice is not paired or the queue has no room for all. cns queue JOB shows how it ended on each;\ncns queue cancel JOB cancels those that have not ended.\nExamples: cns run studio -- git status    cns run studio -- ls -la /tmp\n          cns run studio -- 'cd /srv && make'    cns run studio -- 'printf \"hello\\n\"'\n          cns run studio --secret home:DEPLOY_KEY -- './deploy.sh'\n          cns run studio --env GH_TOKEN=cns://home/GITHUB_PAT -- 'gh pr list'\n          cns run box --broker 'openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat' -- 'python agent.py'\n          cns run studio,nas -- uptime    cns run --all -- 'cns --version'\n          cns run studio -n --when-online -- 'make test'    cns run nas -n --at 02:00 -- './backup.sh'\n          cns run studio,nas,pi -n --when-online -- 'sudo apt-get upgrade -y'";
const SHELL_HELP = "Without a command, starts the remote user's login shell (PowerShell on Windows). At a terminal it\nruns in a session of its own, shell-1, shell-2 and so on, which survives disconnects and ends with the\nshell or when this terminal closes; Ctrl-] detaches and leaves it running for --attach NAME.\nIt is shown as ssh shows a shell: its lines scroll into this terminal's own scrollback, and\nevery key but the detach key goes to the session; --key none sends that one too. CNS_KEY sets\nthe key for cns shell and cns ui alike. As over ssh, clear on the device also clears this\nterminal's scrollback. If cns is killed outright (kill -9) while a full-screen program has the\nterminal, run reset to get the terminal back.\n--kitty-keys passes the kitty keyboard protocol on, for programs that ask for it, such as\nClaude Code and Neovim: they then see Shift+Enter, Ctrl+Enter and the like as their own keys.\nIt needs a terminal that speaks the protocol (kitty, Ghostty, foot, Alacritty, iTerm2, Warp,\nWindows Terminal, Rex; not Apple Terminal) and cns 1.10.0 or later on the device; without\neither it changes nothing and says so. The detach key keeps working. A terminal attached to the\nsame session without it, or cns ui, types plain keys there: Shift+Enter is Enter from that one.\nAfter kill -9 the terminal may type codes such as 9;5u: run reset.\nOtherwise everything after -- is the command, in the remote shell's syntax; several words are\njoined with spaces, as ssh does. A local terminal is switched to raw mode, so keys such as\nCtrl-C go to the remote program. Piped input is forwarded verbatim; send \\x04 yourself for Ctrl-D.\n--screen prints what the terminal shows, like tmux capture-pane; combine it with --timeout to\nsnapshot a program that keeps running.\n--name starts a session that outlives this command; --timeout then limits its lifetime.\n--attach NAME without a device joins NAME on the paired device that runs it, found as cns sessions\nlists them; when two devices run one, it lists the command for each and joins neither.\n-d --session NAME types the command into the session NAME and returns. The session is a login\nshell that keeps running on the device: the first -d starts it, and each later one types another\ncommand into the same shell, so its directory and variables carry over. A program still running\nthere receives what is typed. Read the result with cns screen, join with --attach, end it with\ncns kill. --cwd, --timeout, --term and --secret apply when the session starts.\n-d --screen waits for the command to end, prints what the session shows from the line it was typed\non, and exits 0 with the session still running, whatever the command's status; when the shell\nexits, with the shell's status. The device's\ncns 2.1.0 or later says when the command ends; with an older one, or on Windows, it is once nothing\nnew shows for two seconds. A command that waits for input keeps it waiting: Ctrl-C stops waiting.\n--secret NAME sets a mesh secret this device reads as the variable NAME of the program or session\nstarted; MESH:NAME says which mesh when two hold the name. Values cross the encrypted link beside\nthe command, never in it. A terminal, a session and --screen are not concealed: what the program\nprints of a value shows as it is, where cns run would conceal it. See cns secret --help. --env VAR=VALUE and --env-file FILE set variables\nby the name given, to a literal or to cns://MESH/NAME, resolved here first, as with cns run.\nExamples: cns shell studio    cns shell studio --cwd /srv/app -- 'claude'    printf 'ls\\nexit\\n' | cns shell studio\n          cns shell studio --screen --timeout 5000 -- 'htop'\n          cns shell studio --name build -- 'make watch'    cns shell studio --attach build    cns shell --attach build\n          cns shell studio -d --session work -- 'cd /srv/app && make'    cns screen studio work\n          cns shell -d -D studio -s work -p -- 'make test'\n          cns shell studio --secret NPM_TOKEN -- 'npm publish'";
const CP_HELP = `Either path, or both, is on a paired device, written DEVICE:PATH. A relative or ~/ remote path\nstarts at the remote user's home. A destination that is a directory, or ends with /, receives\nthe source under its own name; with -T it is the copy itself, so cns cp -r -T ./site\nstudio:/srv/www fills an existing www. New files keep the source's permission bits. -r copies\na directory; links to files are copied as files, links to directories and special files are\nskipped, and the command then exits 1. Between two paired devices the data passes through\nthis one. Needs the files grant on each paired device.\nTo copy from here to several devices, name them before the colon, studio,nas:PATH, or give --all\nfor every paired device and write :PATH. Each gets the copy cns cp makes to one, 8 at a time.\nThen a line for each says what it got, or why not and what to run, and a last line gives the\ncns cp for those that did not get it. Exit 0 when every device got all of it, else 1.\nEach file is written as .NAME.cns-part beside NAME until it is whole, then replaces NAME,\nkeeping its permission bits. When a link drops, cp tries to reach the device again for up to\n2 minutes, then continues each file from the last part the other side confirmed. If it stops,\nrunning the same cns cp again continues from the .NAME.cns-part, here or on a device whose cns\nhashes and renames files. Two cns cp runs to one file at once are not supported: the file can\nend up holding zeros. Ctrl-C exits 130. Progress shows on a terminal.\n${CP_FIND_HELP}\nExamples: cns cp ./build.tar.gz studio:/tmp/    cns cp studio:~/notes.txt .\n          cns cp -r ./site studio:/srv/    cns cp -r studio:~/photos nas:~/backup/\n          cns cp ./setup.sh studio,nas,pi:~/bin/    cns cp -r --all ./dotfiles :\n          cns cp --find 'Report 2026' .    cns cp --find '*.pdf' --newest ~/Downloads/`;
const OPEN_HELP = `A relative or ~/ PATH starts at the remote user's home. The file is copied, with the files grant\ncns cp uses, into a new private folder in this device's temporary directory, and opened with the\napp this device opens such files with: open on macOS, xdg-open (or gio) on Linux, wslview or\nWindows PowerShell's Invoke-Item in WSL and on Windows. The copy's path is printed, and the first\ncns open a day later removes it. Only these types open, as their apps show them rather than run\nthem; for any other file, copy it with cns cp and open it yourself:\n  .pdf .txt .md .log .json .png .jpg .jpeg .gif .webp .bmp .tif .tiff .heic .heif .avif\n  .mp3 .m4a .aac .wav .flac .ogg .opus .mp4 .m4v .mov .mkv .webm .avi\n${OPEN_FIND_HELP}\nExamples: cns open studio:~/report.pdf    cns open nas:/srv/photos/cat.jpg\n          cns open --find 'Report 2026'    cns open --find '*.pdf' --newest`;
const SESSIONS_HELP = "Without a device, each paired device that lets this one list its sessions is asked at once, through\nthe local daemon's link when it has one. Devices that do not, or do not answer within 10 seconds,\nare named on stderr. Exit 0 when every device asked answered, 1 when one did not.\n--json then prints one entry per device: { device, state, sessions | reason }, where state is\nlisted, not-granted, refused or unreachable.\n--peek also prints the last 5 lines of each session's screen (--lines N, up to 50; blank lines at\nthe bottom do not count), with or without a device. Each device is asked as above, and has the\nsame 10 seconds to send its list and screens. Screens are read as cns screen reads them, which\nneeds sessions:view (or having started the session): a device that lets this one list sessions\nbut not view them shows their names and the command to run there to allow it. Up to 16 sessions\nper device are shown. Text from a device shows without control or format characters, each line\ncut to the terminal's width. With --json, each of the first 16 sessions has lines, or error when\nits screen could not be read; sessions past the 16th have neither.\n--watch shows that view on this terminal, redrawn every 2 seconds until Ctrl-C, which exits 0.\nEach device is asked again over the same link once it has answered, so one that is asleep holds\nback no other. It marks a session whose output has not changed for a minute, which is often one\nwaiting for an answer. It only reads screens: it types nothing and does not attach.\nExamples: cns sessions --peek    cns sessions studio --peek --lines 10    cns sessions --watch";
const KEYS_HELP = `Each argument is a tmux-style key name or literal text, up to ${MAX_KEYS} arguments:\n  Enter Tab BTab Escape Space BSpace Up Down Left Right Home End PageUp PageDown\n  Insert Delete F1-F12, and C-, M- or S- prefixes, such as C-c, M-x, C-Left or S-Tab.\nArguments that are not key names are typed as they are. Put -- before text starting with -.\n--to NAME takes the place of DEVICE and NAME, so every argument is typed.\nExamples: cns keys studio build 'make test' Enter    cns keys studio build C-c\n          cns keys studio build -- -n Enter          cns keys --to build C-c`;
const SCREEN_HELP = "--until exits 0 once the text appears, 1 if the program ends first and 124 on timeout,\nprinting the screen in each case. It checks the screen after every chunk of output.\nExamples: cns screen studio build    cns screen build --until PASS";
const FOUND_HELP = "Without a device, cns screen NAME, cns keys --to NAME KEYS... and cns shell --attach NAME ask\nevery paired device for its sessions, as cns sessions does, each within 10 seconds, and use the\none device that runs NAME. One where NAME has ended counts only when none runs it, and cns says\nwhich it used. A device that may not be listed but lets this one view (or for keys, type into)\nits sessions may have NAME too: keys, and --attach with its input piped, then do nothing, and\nscreen, and --attach from a terminal, say so. When two devices have NAME, nothing is done and\nthe command for each, as typed with the device, is listed; when none has it, the devices that\ncould not be asked are named; both exit 1. One argument to cns screen or cns kill is the\nsession's name, two are DEVICE NAME. cns kill NAME ends nothing: it prints the command with the\ndevice.";

/**
 * `cns daemon`, with the start, stop and restart subcommands cli-program gives it. Given --bind,
 * --port and --state instead, it runs the daemon itself, as `cns up` and the services start it; those
 * options are hidden because `cns up` chooses them and supervises the daemon.
 */
export function daemonCommand(run: (config: DaemonConfig) => unknown, subcommands: AnyCommand[] = [], act: Act = handler): AnyCommand {
  const command = Command.make("daemon", {
    bind: hidden(text("bind", undefined, "address", "Numeric interface address")),
    port: hidden(text("port", undefined, "port", "TCP port")),
    state: hidden(text("state", undefined, "path", "Daemon state file")),
    service: hidden(toggle("service", undefined, "Run in the foreground for launchd or systemd (used by cns up --install)")),
    supervise: hidden(toggle("supervise", undefined, "Run the daemon with --service and restart it after a failure (used by the Windows scheduled task)")),
  }, act((given) => {
    const missing = (["bind", "port", "state"] as const).filter((name) => given[name] === undefined);
    if (missing.length === 3 && !given.service && !given.supervise) throw new HelpWanted(["cns", "daemon"]);
    if (missing.length) throw new Error(`Running the daemon needs --${missing.join(", --")}. To manage it, use cns daemon start, stop or restart.`);
    const { bind, port, service, supervise, state } = daemonOptionsSchema.parse({ ...given });
    return run({ role: "daemon", bind, port, url: endpointUrl(bind, port), remote: !isLoopback(bind), service, ...supervise ? { supervise: true as const } : {}, state });
  })).pipe(describe("Start, stop or restart this device's peer daemon"));
  return subcommands.length ? Command.withSubcommands(command, subcommands) : command;
}

/** Whether a file is saved for a paired device named `name`, which a name no device can have is not. */
function savedAs(name: string): boolean {
  try { return peerFileExists(name); } catch { return false; }
}

/**
 * Whether cns run takes `name` as a one-off code (one-off.ts): it is shaped as one and no paired
 * device is saved under it. A record that cannot be read counts as saved, so its error shows.
 */
function isOneOffCode(name: string): boolean {
  if (!looksLikeOneOffCode(name)) return false;
  // A whole code holds a colon, which no device's name does.
  if (name.includes(":")) return true;
  try { return getPeer(name) === undefined; } catch { return false; }
}

/** The one-off code cns run was given in place of a device: one word, or the number and words typed with spaces, as cns pair takes them. */
function typedCode(before: string[]): string | undefined {
  const typed = before.length === 1 ? before[0]! : before.length === 1 + 3 ? before.join("-") : undefined;
  return typed !== undefined && isOneOffCode(typed) ? typed : undefined;
}

/**
 * cns run CODE: the command and the options that apply to a device that is not paired. The ones
 * that need a paired device are refused, and CNS_CWD, set for paired devices, does not apply.
 */
function oneOffRun(code: string, flags: PeerFlags, command: string): CodeRunConfig {
  const paired = ([["secret", "--secret"], ["env", "--env"], ["envFile", "--env-file"], ["whenOnline", "--when-online"], ["at", "--at"], ["all", "--all"]] as const).find(([option]) => flags[option] !== undefined && flags[option] !== false);
  if (paired) throw new Error(`${paired[1]} needs a paired device; a one-off code runs one command at once, with no mesh secrets.`);
  const { cwd, timeout, noStdin } = peerOptionsSchema.parse({ cwd: flags.cwd, timeout: flags.timeout, noStdin: flags.noStdin });
  return { code, command, ...cwd === undefined ? {} : { cwd }, ...timeout === undefined ? {} : { timeoutMs: timeout }, stdin: !noStdin };
}

/**
 * The commands that reach one paired device: run, shell, cp, open, sessions, keys, screen and kill.
 * `run` gets a SessionCommand for a session named without its device.
 */
export function peerCommands(
  run: (config: PeerConfig | SessionCommand) => unknown,
  everywhere: (config: SessionsEverywhereConfig) => unknown = () => { throw new Error("sessions requires a paired device's name."); },
  act: Act = handler,
  byCode: (config: CodeRunConfig) => unknown = () => { throw new Error("cns run takes a one-off code here only from the command line."); },
): AnyCommand[] {
  const device = "The paired device's name, as cns pair saved it";
  const session = (description: string) => text("session", "s", "name", description);
  /** What run and shell start a program with. */
  const starting = {
    device: deviceFlag(),
    cwd: text("cwd", "w", "path", "Absolute working directory on the device (env: CNS_CWD)"),
    timeout: text("timeout", "t", "ms", `Command timeout, 0-${MAX_TIMEOUT_MS} ms (0 disables it)`),
    secret: list("secret", "e", "names", "Set mesh secrets this device reads as the program's environment variables: NAME or MESH:NAME, separated by commas or given again"),
    env: list("env", "E", "VAR=VALUE", "Set the program's variable VAR: to a literal, or to a mesh secret this device reads, written cns://MESH/NAME; given again for more"),
    envFile: list("env-file", "F", "file", "Set the variables a file here names, VAR=VALUE a line, values literal or cns://MESH/NAME; --env wins over it"),
    noWake: noWakeFlag,
  };
  /** run and shell: the device, then -- and the command, which the remote shell reads. */
  const program = (role: "run" | "shell", first: string | undefined, rest: string[], options: PeerFlags & { all?: boolean }, invocation: Invocation) => {
    // Everything after the first -- is the command. Effect hands those words over as the last
    // operands, also when DEVICE was left out: what came before -- is the rest.
    const delimited = invocation.rest !== undefined;
    const words = invocation.rest ?? [];
    const operands = first === undefined ? [] : [first, ...rest];
    const before = operands.slice(0, operands.length - words.length);
    // cns run CODE -- command: one command on a device that showed a code with cns serve.
    // Without --, every word is an operand: the first may still be a code, which then says how to give the command.
    const code = role === "run" && options.device === undefined ? typedCode(delimited ? before : before.slice(0, 1)) : undefined;
    if (code !== undefined) {
      if (!delimited) throw new Error(`run requires -- before its command: cns run ${code} -- command.`);
      const command = words.join(" ");
      if (!command.trim() || command.length > 8192) throw new Error("Command must contain 1-8192 characters.");
      return byCode(oneOffRun(code, options, command));
    }
    if (options.device !== undefined && before.length) throw new Error(`With --device, give no DEVICE argument: cns ${role} --device ${options.device} -- command.`);
    const all = options.all === true;
    if (all && (before.length || options.device !== undefined)) throw new Error("Name the devices or give --all, not both: cns run studio,nas -- command, or cns run --all -- command.");
    // cns shell --attach NAME without a device: the device that runs the session is found.
    const found = role === "shell" && options.attach !== undefined && options.device === undefined && !before.length;
    const { device: name, rest: extra } = all || found ? { device: undefined, rest: [] } : deviceAndRest(role, before, options.device, "DEVICE -- command");
    if (options.broker !== undefined && (all || name?.includes(","))) throw new Error("--broker runs one command on one device: name one, as in cns run studio --broker 'openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY' -- command.");
    if (extra.length || (!delimited && role === "run")) {
      throw new Error(`${role} requires -- before its command: cns ${role} DEVICE -- command.`);
    }
    // Several words are joined with spaces, as ssh does, and the remote shell parses the result;
    // one quoted string reaches it unchanged.
    const commandOption = role === "shell" ? options.command : undefined;
    if (commandOption !== undefined && delimited) throw new Error("Give the command once: after --command, or after --.");
    const shellCommand = delimited ? words.join(" ") : commandOption;
    if (shellCommand !== undefined && (!shellCommand.trim() || shellCommand.length > 8192)) throw new Error("Command must contain 1-8192 characters.");
    const valued = options.secret !== undefined ? "--secret" : options.env !== undefined ? "--env" : options.envFile !== undefined ? "--env-file" : undefined;
    // A queued command takes no secret's value at all, which resolveOptions says, for one device or several.
    const queued = options.whenOnline === true || options.at !== undefined;
    const fleet = role === "run" ? runFleet(name, queued ? undefined : valued) : undefined;
    const config = resolveOptions(role, options, fleet ? fleet[0]!.name : name, fleet !== undefined);
    if (config.attach && shellCommand !== undefined) throw new Error("--attach joins a running session; it does not take a command.");
    if (config.detached && config.screen && shellCommand === undefined) throw new Error("-d --screen prints what a command shows: give the command after --, or with --command.");
    if (!config.expect) return run({ ...config, command: shellCommand, argv: invocation.argv });
    return run({ ...config, command: shellCommand, ...fleet ? { fleet } : {} });
  };
  /**
   * keys, screen and kill: the device, then the session's name, then for keys what to type. Without
   * the device, the one that runs the session is found: screen and kill then take the name as their
   * one argument or with --session, and keys with --to, as its arguments are what it types.
   */
  const inSession = (role: "keys" | "screen" | "kill", first: string | undefined, values: string[], { to, ...options }: PeerFlags & { to?: string }, invocation: Invocation) => {
    const usage = role === "keys" ? "DEVICE NAME KEYS..." : "DEVICE NAME";
    const operands = first === undefined ? [] : [first, ...values];
    if (to !== undefined && (options.device !== undefined || options.session !== undefined)) {
      throw new Error(`--to finds the device that runs the session, so it goes without --device and --session. With the device: cns keys ${usage}`);
    }
    if (role === "screen" && !operands.length && options.device === undefined && options.session === undefined) {
      throw new Error("screen requires a session's name: cns screen NAME, on the device that runs it, or cns screen DEVICE NAME.");
    }
    const found = role === "keys" ? to !== undefined : options.device === undefined && operands.length === (options.session === undefined ? 1 : 0);
    const { device: target, rest: args } = found ? { device: undefined, rest: operands } : deviceAndRest(role, operands, options.device, usage);
    const given = options.session ?? to ?? args.shift();
    if (given === undefined) throw new Error(`${role} requires a session's name: cns ${role} ${usage}, or --session NAME.`);
    const name = sessionNameSchema.parse(given);
    // cns keys studio --to NAME would type studio into NAME wherever it runs: the device meant goes first, without --to.
    if (to !== undefined && args[0] !== undefined && savedAs(args[0])) {
      throw new Error(`--to types every argument, and ${args[0]} is a paired device's name. Give the device first instead: cns keys ${args[0]} ${name} KEYS...`);
    }
    if (role === "keys") {
      if (!args.length) throw new Error(found ? "keys requires at least one key or text: cns keys --to NAME KEYS..." : "keys requires at least one key or text after the session name: cns keys DEVICE NAME KEYS..., or cns keys --to NAME KEYS... to find the device.");
      if (args.length > MAX_KEYS) throw new Error(`keys accepts at most ${MAX_KEYS} keys.`);
    } else if (args.length) {
      throw new Error(options.session !== undefined || options.device !== undefined
        ? `${role} takes one session name: with --device or --session, leave that argument out: cns ${role} --device DEVICE --session NAME.`
        : `${role} takes one session name.`);
    }
    const config = { ...resolveOptions(role, options, target), name, keys: role === "keys" ? args : undefined };
    return run(config.expect ? config : { ...config, argv: invocation.argv });
  };
  const operandsOfSession = { device: optionalOperand("device", `${device}, or --device`), arguments: operands("arguments") };
  const optionsOfSession = { device: deviceFlag(), session: session("The session, in place of the NAME argument") };
  return [
    Command.make("run", {
      device: optionalOperand("device", `${device}, or --device`), command: commandLine("command"),
      options: {
        ...starting,
        noStdin: toggle("no-stdin", "n", "Do not forward this process's stdin to the command"),
        broker: list("broker", "b", "route", "Let the command call an API with a key that stays here: NAME=https://HOST/BASE,bearer=cns://MESH/SECRET[,prefix=/PATH][,method=GET|POST]; given again for more"),
        all: toggle("all", "a", "Run on every paired device at once, in place of DEVICE"),
        whenOnline: toggle("when-online", "W", "Queue the command on this device's daemon, print its ID and return; it runs once the device is online (see cns queue)"),
        at: text("at", "A", "time", "Queue it to run at this local time, HH:MM or YYYY-MM-DDTHH:MM, or once the device is online after that"),
      },
    }, act(({ device: first, command, options }, invocation) => program("run", first, command, options, invocation))).pipe(
      describe("Execute one shell command on a paired device, or on several at once, and exit with its status", RUN_HELP, "<device>[,<device>...] [options] -- <command...>")),
    Command.make("shell", {
      device: optionalOperand("device", `${device}, or --device`), command: commandLine("command"),
      options: {
        ...starting,
        cols: text("cols", "x", "n", "Terminal width (default: this terminal's, else 80)"),
        rows: text("rows", "y", "n", "Terminal height (default: this terminal's, else 24)"),
        term: text("term", "T", "name", "TERM for the remote program (default: xterm-256color)"),
        screen: toggle("screen", "p", "Print the rendered screen when the program ends instead of its raw output; with -d, once the command ends"),
        history: text("history", "H", "lines", `With --screen, include up to ${MAX_SCREEN_HISTORY} scrollback lines`),
        name: text("name", "N", "name", "Start a named session in the background and return; see cns keys, screen and kill"),
        attach: text("attach", "a", "name", "Attach to a named session, without a device on the one that runs it; Ctrl-] detaches and leaves it running"),
        detached: toggle("detached", "d", "Type the command into a session that keeps running on the device, starting it if needed, and return"),
        session: session("With -d, the session to run the command in (default: the next free shell-N, whose name is printed)"),
        command: text("command", "c", "command", "The command, in place of -- command"),
        key: text("key", "k", "key", "The key that detaches, such as C-b, or none to send every key to the session (default: CNS_KEY, else C-])"),
        kittyKeys: toggle("kitty-keys", "K", "Let programs in the session tell keys such as Shift+Enter from Enter; CNS_KITTY_KEYS=1 does the same"),
      },
    }, act(({ device: first, command, options }, invocation) => program("shell", first, command, options, invocation))).pipe(
      describe("Open an interactive terminal (PTY) on a paired device, or start a named session", SHELL_HELP, "<device> [options] [-- <command...>]")),
    Command.make("cp", {
      source: operand("source"), destination: operand("destination"),
      options: {
        noWake: noWakeFlag,
        recursive: toggle("recursive", "r", "Copy directories and everything in them"),
        noTargetDirectory: toggle("no-target-directory", "T", "Copy to the destination itself, never into it: a directory there receives a directory's entries"),
        all: toggle("all", "a", "Copy to every paired device at once; the destination is then :PATH, the path on each"),
        find: toggle("find", "F", "Find the file by name on every paired device that grants files, as cns find does, and copy it here: the source is then part of its name, or a glob"),
        newest: toggle("newest", "N", "With --find, copy the newest of several files that match instead of listing them"),
      },
    }, act(({ source, destination, options: { recursive, noTargetDirectory, all, find, newest, ...options } }, invocation) => {
      if (newest && !find) throw new Error("--newest goes with --find: cns cp --find NAME --newest DEST.");
      if (find) {
        refuseFindTo(source, destination, all === true);
        const copy: CopyRequest = { source: { path: "" }, destination: { path: destination }, recursive: recursive === true, ...noTargetDirectory ? { noTargetDirectory: true } : {} };
        return run({ ...resolveOptions("cp", options, undefined) as Omit<SessionCommand, "argv">, copy, find: { pattern: source, newest: newest === true }, argv: invocation.argv });
      }
      const from = splitRemote(source);
      // --all leaves the devices out of DEVICE:PATH, as cns run --all leaves out DEVICE.
      if (all && !destination.startsWith(":")) throw new Error("With --all, write the destination as :PATH, the path on each device, as in cns cp --all ./setup.sh :bin/.");
      if (!all && destination.startsWith(":")) throw new Error(`Name the paired device before the colon: DEVICE${destination}; or give --all to copy to every paired device.`);
      const to = all ? { target: "", path: destination.slice(1) } : splitRemote(destination);
      if (!from && !to) throw new Error("cp needs a path on a paired device, written DEVICE:PATH.");
      if ((!from && !source) || (!to && !destination)) throw new Error("cp needs a local path.");
      if (from?.target.includes(",")) throw new Error("cp copies from one device: cns cp DEVICE:PATH DESTINATION, once for each device.");
      const copy: CopyRequest = {
        source: from ? { device: from.target, path: from.path } : { path: source },
        destination: to ? { device: to.target, path: to.path } : { path: destination },
        recursive: recursive === true,
        ...noTargetDirectory ? { noTargetDirectory: true } : {},
      };
      // To several devices: the same copy to each, from this device only, as through this one each would read the source again.
      if (to && (all || to.target.includes(","))) {
        if (from) throw new Error(viaHere(from, source, destination, { recursive, noTargetDirectory, all }));
        const fleet = fleetOf(all ? undefined : to.target, "cns cp ./setup.sh studio,nas:bin/", "copy to");
        return run({ ...resolveOptions("cp", options, fleet[0]!.name), copy: { ...copy, destination: { path: to.path } }, fleet });
      }
      // The command connects to the source device when there is one, else to the destination.
      const config = resolveOptions("cp", options, (from ?? to)!.target);
      if (from && to && to.target !== from.target) return run({ ...config, copy, copyTo: resolvePeer(to.target) });
      return run({ ...config, copy });
    })).pipe(describe("Copy files or directories between this device and a paired device, between two paired devices, or from here to several", CP_HELP, "[options] <source> <destination>")),
    Command.make("open", {
      file: operand("file", "The file, written DEVICE:PATH; with --find, part of its name, or a glob"),
      options: {
        find: toggle("find", "F", "Find the file by name on every paired device that grants files, as cns find does, and open it"),
        newest: toggle("newest", "N", "With --find, open the newest of several files that match instead of listing them"),
      },
    }, act(({ file, options: { find, newest } }, invocation) => {
      if (newest && !find) throw new Error("--newest goes with --find: cns open --find NAME --newest.");
      if (find) return run({ ...resolveOptions("open", {}, undefined) as Omit<SessionCommand, "argv">, find: { pattern: file, newest: newest === true }, argv: invocation.argv });
      const remote = splitRemote(file);
      if (!remote) throw new Error("open opens a file on a paired device: cns open DEVICE:PATH, such as cns open studio:~/report.pdf.");
      if (remote.target.includes(",")) throw new Error("open opens one file from one device: cns open DEVICE:PATH, once for each device.");
      return run({ ...resolveOptions("open", {}, remote.target), open: remote.path });
    })).pipe(describe("Open a file on a paired device with this device's default app, from a private copy here", OPEN_HELP, "[options] <device:path>")),
    Command.make("sessions", {
      device: optionalOperand("device", `${device}; without one, every paired device`),
      options: {
        device: deviceFlag(), json: toggle("json", "j", "Print the sessions as JSON"),
        peek: toggle("peek", "p", "Also print the last lines of each session's screen"),
        watch: toggle("watch", "w", `Show the --peek view on this terminal, redrawn every ${WATCH_MS / 1000} seconds until Ctrl-C, and mark sessions with no new output for a minute`),
        lines: text("lines", "n", "count", `With --peek or --watch, the screen lines shown per session (default ${PEEK_LINES}, at most ${MAX_PEEK_LINES})`),
      },
    }, act(({ device: argument, options: { peek, watch, lines, ...options } }) => {
      const name = oneDevice("sessions", argument, options.device);
      const peeking = peekOptions(peek, watch, lines, options.json);
      if (name !== undefined && !peeking) return run(resolveOptions("sessions", options, name));
      return everywhere({ role: "sessions", everywhere: true, json: options.json === true, ...peeking ? { peek: { ...peeking, ...name === undefined ? {} : { device: name } } } : {} });
    })).pipe(describe("List a paired device's named PTY sessions, or without a device, every paired device's", `${NAMED_SESSIONS}\n\n${SESSIONS_HELP}`, "[device] [options]")),
    Command.make("keys", {
      ...operandsOfSession,
      options: {
        ...optionsOfSession,
        to: text("to", "t", "name", "The session, on whichever paired device runs it, in place of the DEVICE and NAME arguments"),
        literal: toggle("literal", "l", "Send every argument as literal text, without key names"),
      },
    }, act(({ device: first, arguments: values, options }, invocation) => inSession("keys", first, values, options, invocation))).pipe(
      describe("Send keys to a named PTY session", `${NAMED_SESSIONS}\n\n${KEYS_HELP}\n\n${FOUND_HELP}`, "<device> [options] <name> <keys...>")),
    Command.make("screen", {
      device: optionalOperand("device", `${device}, or --device; without it, the device that runs the session`), arguments: operands("arguments"),
      options: {
        ...optionsOfSession,
        history: text("history", "H", "lines", `Include up to ${MAX_SCREEN_HISTORY} scrollback lines`),
        until: text("until", "u", "text", "Wait until the screen shows this text, then print it"),
        timeout: text("timeout", "t", "ms", "With --until, stop waiting after this long (default: 30000; 0 waits indefinitely)"),
      },
    }, act(({ device: first, arguments: values, options }, invocation) => inSession("screen", first, values, options, invocation))).pipe(
      describe("Print a named PTY session's screen, optionally once it shows some text", `${NAMED_SESSIONS}\n\n${SCREEN_HELP}\n\n${FOUND_HELP}`, "[device] [options] <name>")),
    Command.make("kill", { ...operandsOfSession, options: optionsOfSession },
      act(({ device: first, arguments: values, options }, invocation) => inSession("kill", first, values, options, invocation))).pipe(
      describe("End a named PTY session and remove it", `${NAMED_SESSIONS}\n\n${FOUND_HELP}`, "<device> [options] <name>")),
  ];
}

/** cns sessions --peek, --watch and --lines: undefined without --peek or --watch. */
function peekOptions(peek: boolean | undefined, watch: boolean | undefined, lines: string | undefined, json: boolean | undefined): { lines: number; watch: boolean } | undefined {
  if (!peek && !watch) {
    if (lines !== undefined) throw new Error(`--lines goes with --peek or --watch: cns sessions --peek --lines ${strictlyPrintable(lines)}.`);
    return undefined;
  }
  if (watch && json) throw new Error("--watch redraws a terminal and prints no JSON. For JSON, run cns sessions --peek --json, as often as you need.");
  const count = lines === undefined ? PEEK_LINES : /^\d+$/.test(lines) ? Number(lines) : NaN;
  if (!Number.isInteger(count) || count < 1 || count > MAX_PEEK_LINES) throw new Error(`--lines takes a whole number from 1 to ${MAX_PEEK_LINES}, such as cns sessions --peek --lines ${PEEK_LINES}.`);
  return { lines: count, watch: watch === true };
}

/**
 * The devices cns run runs on when it names several, DEVICE,DEVICE, or none with --all; undefined
 * for one. Each name must be a paired device, so a misspelt or removed one runs nothing anywhere.
 */
function runFleet(name: string | undefined, valued: string | undefined): ExpectedPeer[] | undefined {
  if (name !== undefined && !name.includes(",")) return undefined;
  if (name === undefined && valued) throw new Error(`${valued} gives its values to each device: name them, as in cns run studio,nas ${valued === "--secret" ? "--secret NAME" : valued === "--env" ? "--env VAR=cns://MESH/NAME" : "--env-file FILE"} -- command, rather than --all.`);
  return fleetOf(name, "cns run studio,nas -- command", "run on");
}

/**
 * Why cns cp does not copy `source`, on a paired device, to several devices, and the two cns cp
 * that do it through this one, quoted for this device's shell: here under the source's own name
 * (its device's name when the path does not end in one, as a home or a drive's root), then from here as asked.
 */
function viaHere(from: { target: string; path: string }, source: string, destination: string, flags: { recursive?: boolean; noTargetDirectory?: boolean; all?: boolean }): string {
  const shell = process.platform === "win32" ? "pwsh" : "bash";
  // The last part names the copy here, unless it is no folder's own name: ., .., ~ or a drive's root such as C:.
  const last = from.path.split(/[\\/]/).filter(Boolean).at(-1);
  const name = last === undefined || /^(\.\.?|~|[A-Za-z]:)$/.test(last) ? undefined : last;
  const here = `./${name ?? from.target}`;
  const r = flags.recursive ? " -r" : "";
  const first = name ? `cns cp${r} ${pasteWord(source, shell)} .` : `cns cp${r} -T ${pasteWord(source, shell)} ${pasteWord(here, shell)}`;
  const then = `cns cp${r}${flags.noTargetDirectory ? " -T" : ""}${flags.all ? " --all" : ""} ${pasteWord(here, shell)} ${pasteWord(destination, shell)}`;
  return `cp copies to several devices only from this device. Copy the source here first, then from here:\n  ${first}\n  ${then}`;
}

/**
 * cp --find copies the file it finds to this device only: a destination on a paired device, on
 * several or on every one (--all) is refused, with the commands that copy it there, quoted for
 * this device's shell.
 */
function refuseFindTo(pattern: string, destination: string, all: boolean): void {
  const shell = process.platform === "win32" ? "pwsh" : "bash";
  const to = all || destination.startsWith(":") ? { target: "," } : splitRemote(destination);
  if (!destination) throw new Error("cp --find needs a destination here: cns cp --find NAME ., or a path on this device.");
  if (!to) return;
  const only = "cp --find copies the file it finds to this device only, so the destination is a path here.";
  if (!all && !to.target.includes(",")) {
    throw new Error(`${only} To copy it to ${strictlyPrintable(to.target)}, find it with cns find ${pasteWord(pattern, shell)}, then copy it there: cns cp DEVICE:PATH ${pasteWord(destination, shell)}`);
  }
  throw new Error(`${only} To copy it to several devices, copy it here first, then from here:\n  cns cp --find ${pasteWord(pattern, shell)} .\n  cns cp${all ? " --all" : ""} ./NAME ${all && !destination.startsWith(":") ? ":PATH" : pasteWord(destination, shell)}`);
}

/**
 * The devices `names` lists, DEVICE,DEVICE, or with none (--all) every paired device, for a command
 * that reaches several; `example` shows how to list them, and `reach` what the command does to them.
 */
export function fleetOf(names: string | undefined, example: string, reach: string): ExpectedPeer[] {
  const listed = names?.split(",") ?? [];
  if (listed.includes("")) throw new Error(`Separate the devices' names with commas alone: ${example}.`);
  const devices = severalDevices(listed);
  if (!devices.length) throw new Error(`No paired devices to ${reach}. Pair with one first: cns pair.`);
  return devices;
}

// The same command definitions are used by the CLI and option unit tests.
export function parseOptions(argv: string[]): PeerConfig | SessionCommand | DaemonConfig | SessionsEverywhereConfig {
  let config: PeerConfig | SessionCommand | DaemonConfig | SessionsEverywhereConfig | undefined;
  const root = Command.make("cns").pipe(Command.withSubcommands([
    ...peerCommands((parsed) => { config = parsed; }, (parsed) => { config = parsed; }),
    daemonCommand((parsed) => { config = parsed; }),
  ]));
  runSync(root, argv, { version: "", output: silent, missingValue });
  if (!config) throw new Error("A peer command is required.");
  return config;
}

const mcpOptionsSchema = z.strictObject({
  state: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  env: z.string().optional().transform((value, ctx) => {
    const names = [...new Set((value ?? "").split(",").map((name) => name.trim()).filter(Boolean))];
    const wrong = names.find((name) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name));
    if (wrong !== undefined) ctx.addIssue({ code: "custom", message: `--env takes variable names separated by commas, such as GITHUB_TOKEN,NPM_TOKEN; ${wrong} is not one.` });
    return names.length ? names : undefined;
  }),
  http: portSchema("--http").optional(),
  httpBind: bindSchema("--http-bind").optional(),
  allowRemote: z.boolean().default(false),
});

/** An mcp command's options as typed. */
type McpFlags = z.input<typeof mcpOptionsSchema>;

function resolveMcpOptions(flags: McpFlags, device: string | undefined): McpConfig {
  // CNS_CWD and CNS_MCP_ENV stand in for --cwd and --env.
  const { state, cwd, env, http, httpBind, allowRemote } = mcpOptionsSchema.parse({ ...flags, cwd: flags.cwd ?? process.env.CNS_CWD, env: flags.env ?? process.env.CNS_MCP_ENV });
  if (state !== undefined && device !== undefined) throw new Error("--state applies to the daemon's linked devices; a named device is reached directly.");
  if (http === undefined) {
    if (httpBind !== undefined) throw new Error("--http-bind requires --http.");
    if (allowRemote) throw new Error("--allow-remote requires --http.");
  }
  const address = httpBind ?? "127.0.0.1";
  if (http !== undefined && !isLoopback(address) && !allowRemote) {
    throw new Error("A non-loopback MCP endpoint exposes shell access. Add --allow-remote only for a trusted LAN/VPN.");
  }
  let expect: McpConfig["expect"];
  if (device !== undefined) {
    const peer = resolvePeer(device);
    expect = { name: peer.name, publicKey: peer.publicKey, addresses: peer.addresses };
  }
  return {
    ...expect ? { expect } : {}, state, cwd, ...env ? { env } : {},
    http: http === undefined ? undefined : { bind: address, port: http, remote: !isLoopback(address) },
  };
}

const MCP_HELP = `By default an MCP client starts cns mcp and talks to it over stdin and stdout. With a device's
name the tools reach that paired device, connecting for each call. Without one they use the
devices linked to this device's daemon (cns up), chosen by name in each call.
--http clients must send Authorization: Bearer TOKEN. TOKEN is CNS_MCP_TOKEN, at least 32
characters, or else a random token printed at startup. Browser origins are refused.
Clients get shell access as the devices' users: connect only clients you would trust with it.
--env GITHUB_TOKEN,NPM_TOKEN lets run_command and start_session set those variables, with the
values they have here, for programs on devices: the agent names them and never sees the values,
unless a program prints them. Only the names listed are offered.
Examples: cns mcp studio    cns mcp --cwd /srv/app    cns mcp studio --env GITHUB_TOKEN
          CNS_MCP_TOKEN=$(openssl rand -hex 32) cns mcp studio --http 47382`;

/** `cns mcp`. */
export function mcpCommand(run: (config: McpConfig) => unknown, act: Act = handler): AnyCommand {
  return Command.make("mcp", {
    device: optionalOperand("device", "A paired device's name; without one, the devices linked to the local daemon"),
    options: {
      device: deviceFlag(),
      state: stateFlag("Without a device, the local daemon's state file"),
      cwd: text("cwd", "w", "path", "Absolute working directory on devices for calls that do not name one (env: CNS_CWD)"),
      env: text("env", "e", "names", "Variables of this process, comma-separated, that tools may set for programs on devices, by name (env: CNS_MCP_ENV)"),
      http: text("http", "p", "port", "Serve Streamable HTTP at http://127.0.0.1:PORT/mcp instead of stdio"),
      httpBind: text("http-bind", "b", "address", "Numeric interface address for --http (default: 127.0.0.1)"),
      allowRemote: toggle("allow-remote", "R", "Explicitly allow a non-loopback --http-bind"),
    },
  }, act(({ device, options: { device: named, ...options } }) => run(resolveMcpOptions(options, oneDevice("mcp", device, named))))).pipe(
    describe("Serve MCP tools that run commands and terminal sessions on paired devices", MCP_HELP, "[device] [options]"));
}

export function parseMcpOptions(argv: string[]): McpConfig {
  let config: McpConfig | undefined;
  const root = Command.make("cns").pipe(Command.withSubcommands([mcpCommand((parsed) => { config = parsed; })]));
  runSync(root, ["mcp", ...argv], { version: "", output: silent, missingValue });
  if (!config) throw new Error("The mcp command did not run.");
  return config;
}
