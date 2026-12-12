import { actionFlag, choice, choiceOperand, Command, commandLine, describe, handler, helpCommand, hidden, list, operand, operands, optionalOperand, run, setting, text, toggle, usageSpec as specOf, versionFlag, type AnyCommand, type Invocation, type Output } from "./cli-kit.js";
import { deviceAndRest, oneDevice } from "./options.js";
import { daemonCommand, deviceFlag, mcpCommand, missingValue, noWakeFlag, peerCommands, stateFlag, type Act } from "./peer-commands.js";
import { taskCommand } from "./task-command.js";
import { agentCommand } from "./agent-command.js";
import { CNS_VERSION } from "./version.js";

/** -f, --token-file: read before or after any command's name. cns up and cns daemon start also list it as their own. */
const tokenFile = text("token-file", "f", "path", "Read the mesh bot token directly from this file instead of CNS_TOKEN");
const tokenFileSetting = setting("token-file", tokenFile);

/** A mesh bot token makes this machine the bot it names before any command runs (mesh-token.ts). */
async function asBot(input: unknown, invocation: Invocation): Promise<void> {
  const file = (input as { tokenFile?: string } | undefined)?.tokenFile ?? invocation.global(tokenFileSetting);
  const token = process.env.CNS_TOKEN;
  if (file === undefined && token === undefined) return;
  const { readBotTokenFile, startAsBot } = await import("./mesh-token.js");
  if (file !== undefined) startAsBot(readBotTokenFile(file), "token file");
  else startAsBot(token!);
  // Children use the saved identity. Never pass them a private key or bootstrap the daemon a second time.
  delete process.env.CNS_TOKEN;
}
const act: Act = (action) => handler(action, asBot);

/**
 * A paired device named as an action's first operand or with --device, the operands after it,
 * and the options without --device, which the commands behind these actions do not take.
 */
const paired = <T extends { device?: string }>(name: string, usage: string, operands: (string | undefined)[], options: T) => {
  const { device: option, ...rest } = options;
  const { device, rest: after } = deviceAndRest(name, operands.filter((operand): operand is string => operand !== undefined), option, usage);
  return { device, after, options: rest as Omit<T, "device"> };
};
const once = (name: string, usage: string, after: string[]) => {
  if (after.length) throw new Error(`${name} takes one device: cns ${name} ${usage}, or --device NAME without the argument.`);
};

/**
 * The cns command line, as Effect CLI commands (cli-kit.ts). `cns --usage-spec` prints it as a
 * usage spec, which usage's tools turn into documentation, completions and SDKs.
 */
export function createCli(): AnyCommand {
  const peer = peerCommands(async (config) => {
    // cp --find and open --find: find the file, as cns find does, and copy or open it from its device.
    if (config.expect === undefined && config.find && (config.role === "cp" || config.role === "open")) {
      const { onDeviceOfFile } = await import("./commands/find.js");
      const found = await onDeviceOfFile({ ...config, role: config.role, find: config.find });
      if (typeof found === "number") { process.exitCode = found; return; }
      config = found;
    }
    // A session named without its device: find the device that runs it, as cns sessions lists them.
    if (config.expect === undefined) {
      const { onDeviceOfSession } = await import("./commands/sessions-everywhere.js");
      config = await onDeviceOfSession(config);
    }
    // --when-online and --at: the local daemon keeps the command and runs it later; nothing connects now.
    if (config.queue) {
      const { queueRun } = await import("./commands/queue-cli.js");
      process.exitCode = await queueRun(config);
      return;
    }
    // --secret, --env and --env-file: read and open the secrets here, before anything connects.
    // They travel as the program's environment in the command's options, never in the command's
    // text. --env and --env-file come after --secret, so they win for a variable both name.
    if (config.secrets || config.bindings) {
      const [{ secretEnv }, { bound }] = await Promise.all([import("./commands/secret-cli.js"), import("./commands/secret-refs.js")]);
      const secrets = config.secrets ? await secretEnv(config.secrets) : {};
      const bindings = config.bindings ? await bound(config.bindings, "remote-run") : { env: {}, secret: [] };
      // What this device opened is concealed in the output here; a literal of --env that replaces a --secret is not (ADR 0027).
      const secretVariables = [...Object.keys(secrets).filter((name) => !Object.hasOwn(bindings.env, name)), ...bindings.secret];
      config = { ...config, env: { ...secrets, ...bindings.env }, secretVariables };
    }
    // --broker: each route's secret is found here before anything connects, and opened only for a request that passed.
    if (config.broker) {
      const { prepareBroker } = await import("./commands/broker-cli.js");
      config = { ...config, brokerKeys: await prepareBroker(config) };
    }
    if (config.role === "cp") {
      const { copyToDevices, runCopy } = await import("./commands/copy-cli.js");
      process.exitCode = await (config.fleet ? copyToDevices : runCopy)(config);
      return;
    }
    if (config.fleet) {
      const { runOnDevices } = await import("./commands/multi-run.js");
      process.exitCode = await runOnDevices(config);
      return;
    }
    // At a terminal, each cns shell DEVICE starts a named session of its own, which survives
    // connection loss; --attach NAME joins one. Piped input gets an unnamed terminal.
    const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
    if (config.role === "shell" && !config.detached && !config.screen && config.command === undefined && (config.attach || (config.name === undefined && interactive))) {
      const { attachPaired, NO_SESSIONS } = await import("./commands/paired-shell.js");
      const outcome = await attachPaired(config);
      if (typeof outcome === "number") { process.exitCode = outcome; return; }
      void NO_SESSIONS;
      // The device does not let this one start sessions: a terminal that ends with the connection is what remains.
      process.stderr.write(`[cns: ${config.expect.name} does not let this device start sessions; opening a terminal that ends with the connection]\n`);
    }
    const { startPeer } = await import("./commands/peer.js");
    await startPeer(config);
  }, async (config) => {
    const { sessionsEverywhere } = await import("./commands/sessions-everywhere.js");
    process.exitCode = await sessionsEverywhere(config);
  }, act, async (config) => {
    const { runByCode } = await import("./commands/one-off-cli.js");
    process.exitCode = await runByCode(config);
  });

  const find = Command.make("find", {
    pattern: operand("pattern", "Part of the file's name, or a glob such as '*.pdf' or 'report-202?.*'"),
    devices: operands("device", "Paired devices to search, separated by spaces or commas (default: each that grants this one files)"),
    options: {
      device: deviceFlag("The devices to search, separated by commas, in place of the DEVICE arguments"),
      in: text("in", "i", "path", "Search this folder and the folders below it on each device; a relative path starts at the home there (default: the home)"),
      timeout: text("timeout", "t", "ms", "How long each device has to answer (default: 10000)"),
      json: toggle("json", "j", "Print one { device, path, size, mtime } object per line, newest first"),
    },
  }, act(async ({ pattern, devices: words, options: { device, ...options } }) => {
    if (device !== undefined && words.length) throw new Error("Name the devices once: cns find PATTERN studio nas, or cns find PATTERN --device studio,nas.");
    const names = (device === undefined ? words : [device]).flatMap((word) => word.split(","));
    if (names.includes("")) throw new Error("Separate the devices' names with spaces or commas: cns find PATTERN studio nas.");
    const { find } = await import("./commands/find.js");
    process.exitCode = await find(pattern, names, options);
  })).pipe(describe("Find files by name on every paired device that grants files, or on those named, at once", [
      "Each device searches its own files, with the files grant it gives this one; up to 8 devices are",
      "searched at once. It searches the folder, its home or --in, and every folder below it but hidden",
      "ones and node_modules, and in a home a Mac's Library or a Windows AppData, which --in can name. Links",
      "are neither entered nor listed. Letters match in either case, but inside [...], and a PATTERN",
      "without * ? [ or { matches any name that holds it. A search ends at a million entries, or as its link closes.",
      "Each file is listed as DEVICE:PATH, newest first, quoted for this shell only where it must be, for",
      "cns cp or cns open. At most 200 are taken from a device and 1000 listed; stderr says when there were",
      "more, and has a line for each device that refused, could not be reached or did not answer within",
      "--timeout, with what to run. Exit 0 when every device searched answered, else 1.",
      "cns cp --find PATTERN DEST and cns open --find PATTERN run this search on every device that grants",
      "files, and copy here or open the one file it finds.",
      "Examples: cns find report    cns find '*.pdf' studio nas    cns find invoice --in Downloads",
      "          cns cp studio:/home/me/Documents/Report\\ 2026.pdf .    cns cp --find 'Report 2026' .",
    ].join("\n"), "[options] <pattern> [device...]"));

  // cns up and cns stop are cns daemon start and cns daemon stop under their older, shorter names.
  const startDetails = "Only paired devices can connect, after authenticating; each gets what cns pair granted it.\nThe daemon also registers at the relay built into cns, so paired devices on other networks reach it\nwith nothing to set up. Links are encrypted end to end, directly or through the relay. Pair with cns pair.\n--install keeps the running daemon's --bind and --port unless given; run it again to change them.";
  const start = (name: string, summary: string) => Command.make(name, {
    tokenFile,
    bind: text("bind", "b", "address", "Interface to listen on (default: every interface; CNS_BIND)"),
    port: text("port", "p", "port", "TCP port (default: 47381; CNS_PORT)"),
    state: stateFlag(),
    install: toggle("install", "i", "Run the daemon as a service that starts at login and restarts if it fails: a launchd agent on macOS, a systemd user service on Linux, a scheduled task on Windows"),
    uninstall: toggle("uninstall", "u", "Stop the service's daemon and remove the service"),
  }, act(async (options) => { const { up } = await import("./commands/pairing-cli.js"); await up(options); })).pipe(describe(summary, startDetails));
  // Named sessions run in processes of their own except on Windows, where they end with the daemon (held-sessions.ts).
  const keeps = process.platform === "win32" ? "" : "; named sessions keep running";
  const endSessions = toggle("end-sessions", "E", "End the named sessions too, also those an older cns left running out of its reach");
  const stop = (name: string, summary: string) => Command.make(name, {
    state: stateFlag(),
    endSessions: process.platform === "win32" ? hidden(endSessions) : endSessions,
  }, act(async (options) => {
    const [{ daemonStatePath, keptSessions, removeStaleState, stopDaemon }, { sessionFacts }, { sessionsHint }, { sessionsLeft }] = await Promise.all([
      import("./commands/daemon.js"), import("./commands/pairing-cli.js"), import("./version.js"), import("./held-sessions.js"),
    ]);
    const state = daemonStatePath(options.state);
    let stopped: Awaited<ReturnType<typeof stopDaemon>> | undefined;
    try { stopped = await stopDaemon(options.state); }
    catch (error) {
      // With no daemon to stop, --end-sessions still ends the sessions one left running: also one
      // that crashed and left its state file, which goes once its daemon does not answer and its pid is gone.
      const none = error instanceof Error && "code" in error && error.code === "ENOENT";
      if (!options.endSessions || !(none || await removeStaleState(options.state))) throw error;
    }
    console.log(stopped ? "Daemon stopped." : "No daemon is running.");
    if (stopped?.ended.length) {
      const hint = sessionsHint(sessionFacts(stopped.status, state));
      console.log(`Named sessions ended with it: ${stopped.ended.join(", ")}.${hint ? ` ${hint}` : ""}`);
    }
    if (options.endSessions) {
      const { sessions, notes } = await sessionsLeft(state, true);
      if (sessions.length) console.log(`Named sessions ended: ${sessions.map(({ name, pid }) => `${name} (holder pid ${pid})`).join(", ")}.`);
      for (const note of notes) console.log(note);
    } else if (stopped?.kept.length) {
      const { sessions, notes } = await sessionsLeft(state, false);
      const pids = new Map(sessions.map(({ name, pid }) => [name, pid]));
      console.log(keptSessions(stopped.kept.map((name) => ({ name, pid: pids.get(name) }))));
      for (const note of notes) console.log(note);
    }
  })).pipe(describe(summary, process.platform === "win32" ? undefined : "Named sessions keep running once the daemon stops, and the next daemon adopts them. cns stop names\neach with its holder's pid; --end-sessions ends them, also when no daemon runs, as after a crash."));
  const restart = Command.make("restart", {
    state: stateFlag(),
    worker: hidden(text("worker", undefined, "ms", "")),
    // From cns up --install, which rewrote the service's file: launchd loads it again rather than start the copy it has.
    reload: hidden(toggle("reload", undefined, "")),
  }, act(async (options) => { const { restart } = await import("./commands/pairing-cli.js"); await restart(options); })).pipe(
    describe("Stop the daemon and start it again as it runs now, also when a paired device runs this, which drops its link", "The daemon comes back through its service when one runs it (systemd restarts it, launchd or Task\nScheduler starts it again), else detached with the same --bind and --port, running this cns. A paired device can run it:\n  cns run studio -- cns daemon restart\nIt then returns at once, the daemon restarts a second later, and the link comes back within seconds.\nNamed sessions keep running across the restart, in processes of their own; a reboot ends them, and\nso does the restart on Windows, or under a systemd unit an older cns wrote until cns up --install\nwrites it again. A daemon that was not running is started."));
  const daemon = daemonCommand(async (config) => {
    if (config.supervise) {
      // The Windows scheduled task's command: Task Scheduler restarts only a task it cannot start.
      const { superviseDaemon } = await import("./service.js");
      await superviseDaemon(config);
      return;
    }
    const { startPeer } = await import("./commands/peer.js");
    await startPeer(config);
  }, [
    start("start", "Run this device as a paired peer: start its daemon, or report the running one (also cns up)"),
    stop("stop", `Stop the daemon and its peer connections${keeps}; a service starts it again at the next login or cns daemon start (also cns stop)`),
    restart,
    helpCommand(["cns", "daemon"]),
  ], act);

  const mcp = mcpCommand(async (config) => {
    const { startMcp } = await import("./commands/mcp.js");
    await startMcp(config);
  }, act);

  const pairedDevice = "A paired device's name, or --device";
  const peers = Command.make("peer").pipe(describe("Manage paired devices: their names, grants and addresses"), Command.withSubcommands([
    Command.make("remove", {
      name: optionalOperand("name", pairedDevice),
      options: {
        device: deviceFlag("The paired device, in place of the NAME argument"),
        fingerprint: text("fingerprint", "F", "fingerprint", "The device with this fingerprint, in place of its name: one another device names otherwise, or one removed here already"),
        everywhere: toggle("everywhere", "E", "For a lost or stolen device: also take it out of the meshes this device runs, the gateway CNS_GATEWAY names if this device is an owner, and every paired device that lets this one run commands"),
        // What --everywhere runs on each device: also the meshes this device runs, and those the device runs.
        meshes: hidden(toggle("meshes", undefined, "")),
        dryRun: toggle("dry-run", "n", "Show what would change in each place, and change nothing"),
        json: toggle("json", "j", "Print each place as JSON: [{ device, place, outcome, detail, next }], device null for this device and the gateway"),
        state: stateFlag(),
      },
    }, act(async ({ name, options: given }) => {
      const { device: _device, ...options } = given;
      // --fingerprint names the device in place of NAME or --device.
      if (options.fingerprint !== undefined && (name !== undefined || given.device !== undefined)) throw new Error("Name the device once: cns peer remove NAME, or cns peer remove --fingerprint FINGERPRINT.");
      const chosen = options.fingerprint === undefined ? paired("peer remove", "NAME", [name], given) : undefined;
      if (chosen) once("peer remove", "NAME", chosen.after);
      const { removeCommand, removePeer } = await import("./commands/remove-everywhere.js");
      process.exitCode = chosen && !options.everywhere && !options.meshes && !options.dryRun && !options.json
        ? await removePeer(chosen.device, options) : await removeCommand(chosen?.device, options);
    })).pipe(describe("Unpair a device: forget it here, and end its links at once; with --everywhere, a lost one everywhere", [
      "For a lost device, on one you trust:  cns peer remove phone --everywhere --dry-run",
      "                                      cns peer remove phone --everywhere",
      "That also takes it out of the meshes this device runs, the gateway CNS_GATEWAY names, and each",
      "paired device that lets this one run commands, by that device's own cns peer remove. Each place",
      "is reported with what to run there or later. Running it again is safe, but narrows again a mesh",
      "allowed again since; once the device is gone here, name it by its fingerprint.",
      "A removed device gets no record here from any mesh again, until you pair with it directly. A mesh",
      "it runs stays at its last list here, and its members may use nothing here; to end it here: cns",
      "mesh leave NAME. cns mesh allow undoes that, but only once cns mesh list NAME shows no device you",
      "do not know.",
      "Exit status with --everywhere, --fingerprint, --dry-run or --json: 0 when done, 4 when a place",
      "still needs something run there, 1 when a place was unreachable or failed.",
    ].join("\n"), "[options] <name>")),
    Command.make("grant", {
      name: optionalOperand("name", pairedDevice), grants: operands("grants"),
      options: { device: deviceFlag("The paired device, in place of the NAME argument"), state: stateFlag() },
    }, act(async ({ name, grants, options: given }) => {
      const { device, after, options } = paired("peer grant", "NAME GRANTS...", [name, ...grants], given);
      const { grant } = await import("./commands/pairing-cli.js"); await grant(device, after, options);
    })).pipe(describe("Let a paired device use more of this device: shell, files, skills, sessions, all, proxy, port:N or permissions", undefined, "[options] <name> <grants...>")),
    Command.make("revoke", {
      name: optionalOperand("name", pairedDevice), grants: operands("grants"),
      options: { device: deviceFlag("The paired device, in place of the NAME argument"), state: stateFlag() },
    }, act(async ({ name, grants, options: given }) => {
      const { device, after, options } = paired("peer revoke", "NAME [GRANTS...]", [name, ...grants], given);
      const { revoke } = await import("./commands/pairing-cli.js"); await revoke(device, after, options);
    })).pipe(describe("Take access away from a paired device, now; without grants, all of it", undefined, "[options] <name> [grants...]")),
    Command.make("address", {
      name: optionalOperand("name", pairedDevice), urls: operands("urls"),
      options: {
        device: deviceFlag("The paired device, in place of the NAME argument"),
        remove: toggle("remove", "r", "Remove these addresses instead of adding them"),
        state: stateFlag(),
      },
    }, act(async ({ name, urls, options: given }) => {
      const { device, after, options } = paired("peer address", "NAME URLS...", [name, ...urls], given);
      if (!after.length) throw new Error("peer address requires at least one address: cns peer address NAME URLS....");
      const { address } = await import("./commands/pairing-cli.js"); await address(device, after, options);
    })).pipe(describe("Add where to reach a paired device, or remove addresses with --remove", undefined, "[options] <name> <urls...>")),
    Command.make("list", {
      json: toggle("json", "j", "Print a JSON array sorted by name, [] when there are none: { name, fingerprint, publicKey, addresses, grants, mesh?, revoked } per device"),
    }, act(async (options) => {
      const { listPeers, revokedDevices } = await import("./peers.js");
      const removed = revokedDevices();
      const peers = listPeers().map((peer) => ({ name: peer.name, fingerprint: peer.fingerprint, publicKey: peer.publicKey, addresses: peer.addresses, grants: peer.grants, ...peer.mesh === undefined ? {} : { mesh: peer.mesh }, revoked: removed.has(peer.fingerprint) }));
      if (options.json) console.log(JSON.stringify(peers, null, 2));
      else for (const peer of peers) console.log(`${peer.name}\t${peer.fingerprint}\t${peer.addresses[0] ?? "-"}`);
    })).pipe(describe("List paired devices")),
    helpCommand(["cns", "peer"]),
  ]));

  const meshCommands = () => import("./commands/mesh-cli.js");
  const meshName = operand("name");
  const mesh = Command.make("mesh").pipe(describe("Let a group of devices all reach each other: one device runs the mesh, the others join with its token or through their pairing with it", [
      "On the device that runs it:  cns mesh create home",
      "                             cns mesh token home   (prints the mesh's join token)",
      "On each device to join:      cns mesh join --token - --name laptop   (paste it; nothing else need be online)",
      "Or on a device paired with it: cns mesh join home --via NAME",
      "                             (NAME: its name for the device that runs the mesh)",
      "Joining lists the device in the mesh when it may use the shell of the device that runs it, as",
      "a pairing gives by default. For one that may not, first run there: cns mesh add home DEVICE.",
      "Every member then reaches every other one, without pairing with each, as far as each allows:",
      "all, unless join's --allow, or later cns mesh allow, says less on that device. The admin's",
      "cns mesh add --limit narrows it for one member. The member list is signed by the device that runs",
      "the mesh, and devices pass the newest one to each other over their encrypted links.",
    ].join("\n")), Command.withSubcommands([
    Command.make("create", { name: meshName, options: { state: stateFlag() } },
      act(async ({ name, options }) => { await (await meshCommands()).createMesh(name, options); })).pipe(describe("Start a mesh that this device runs")),
    Command.make("add", {
      name: meshName, devices: operands("devices", undefined, 1),
      options: {
        limit: text("limit", "l", "grants", "The most each may use on other members, whatever they allow: shell, files, sessions, all, or permissions"),
        gateway: toggle("gateway", "g", "The device is the cns gateway: members let Claude's connectors in through it, never dial it or share secrets with it (default limit: what it may use here)"),
        state: stateFlag(),
      },
    }, act(async ({ name, devices, options }) => { await (await meshCommands()).addMembers(name, devices, options); })).pipe(
      describe("Put devices paired with this one in the mesh, or change the limit of ones in it; one that may use this device's shell can join without it")),
    Command.make("token", {
      name: meshName, bot: optionalOperand("bot"),
      options: {
        allow: text("allow", "a", "grants", "What other members may use on the bot: all, none, shell, files, sessions, or permissions (default: all)"),
        grant: text("grant", "g", "grants", "What the bot may use on this device, the admin: none, shell, files, sessions, all, or permissions (default: none). Not with --reusable: cns mesh allow NAME GRANTS here sets what sandboxes may use"),
        limit: text("limit", "l", "grants", "The most the bot may use on other members, whatever they allow"),
        code: toggle("code", "c", "Show a short code to type on the bot's machine, with cns mesh join --code, instead of printing the token"),
        expires: text("expires", "e", "minutes", "With --code: how long the code stays valid (default: 5)"),
        reusable: toggle("reusable", "r", "A token any number of machines use at once, each under its own name (CNS_NAME), such as sandboxes; BOT names the token"),
        forgetAfter: text("forget-after", "F", "minutes", "With --reusable: how long members keep a sandbox after its last link ends (default: 60)"),
        rotate: toggle("rotate", "R", "With no BOT: replace the mesh's join token; devices it let in stay"),
        revoke: toggle("revoke", "X", "With no BOT: end the mesh's join token; devices it let in stay"),
        state: stateFlag(),
      },
    }, act(async ({ name, bot, options }) => { await (await meshCommands()).botToken(name, bot, options); })).pipe(
      describe("Show the mesh's join token, which lets any device join with nothing else online; or with BOT, a token for a machine nobody sits at", "With no BOT, the mesh's join token goes to stdout: made the first time, shown again after, with\nthe newest member list. On a device to join: cns mesh join --token - --name DEVICE, and paste it.\nIt needs no other device online. Members let it in by the token and this device lists it the first\ntime they meet. Anyone with the token joins, and gets on each member what that member allows\nmembers (all unless cns mesh allow says less), within --limit; on this device, what cns mesh allow\nsets here, nothing until then. Keep it like a password. --rotate replaces it and --revoke ends it;\ndevices this device listed stay either way. Removing a device that joined with it replaces it too.\n\nWith BOT, the token goes to stdout, once; store it as a secret. On the bot's machine, set CNS_TOKEN to it:\nany cns command there first makes the machine the bot, and CNS_TOKEN=... cns up runs it as a member\nthe others reach. For a mounted secret, use cns up --token-file PATH instead of CNS_TOKEN.\nThe token works again on a new machine, one machine at a time. To revoke it\nand free its name on this device: cns mesh remove NAME BOT --unpair.\n\nTo type it by hand instead, on a machine with no other way in:\nOn this device:       cns mesh token home box --allow shell --code   (shows a code and waits)\nOn the bot's machine: cns mesh join --code 42-orbit-canyon-velvet, then cns up\nThe code works once, through the relay, like a pairing code. Three wrong tries end it, and\nnothing is added to the mesh until the right code is typed.\n\nFor sandboxes and other machines a script starts, --reusable makes one token for all of them:\nOn this device:  cns mesh token home sandbox --reusable\nIn each sandbox: CNS_TOKEN=<token> CNS_NAME=SANDBOX_ID cns up\nEach makes its own key and joins under its own name, while this device may be off. Members forget\none after 60 minutes offline (--forget-after); it comes back when it starts again. Members on an\nolder cns leave the mesh, so upgrade them first. To revoke the token and its sandboxes:\ncns mesh remove home sandbox.")),
    Command.make("remove", {
      name: meshName, devices: operands("devices", undefined, 1),
      options: { unpair: toggle("unpair", "u", "Also remove their direct pairings on this admin, end their links and free their names"), state: stateFlag() },
    }, act(async ({ name, devices, options }) => { await (await meshCommands()).removeMembers(name, devices, options); })).pipe(
      describe("Take devices out of the mesh; the other members drop them")),
    Command.make("join", {
      name: optionalOperand("name"), words: operands("words", "With --code, the rest of a code typed as separate words"),
      options: {
        via: text("via", "v", "device", "The device that runs the mesh, by its name here"),
        allow: text("allow", "a", "grants", "What members may use on this device: all, none, shell, files, sessions, or permissions (default: all)"),
        code: text("code", "c", "code", "The code cns mesh token --code shows on the admin: this machine, new to cns, becomes that bot"),
        token: text("token", "t", "token", "The mesh's join token, from cns mesh token NAME on its admin; - reads it from stdin, or a hidden prompt at a terminal. No other device need be online"),
        name: text("name", "n", "name", "With --token: this device's name in the mesh (default: its hostname's)"),
        state: stateFlag(),
      },
    }, act(async ({ name, words, options: { code, ...options } }) => {
      // A code may be typed as one word or as four: with --code, every operand is part of it.
      if (code !== undefined) { await (await meshCommands()).joinMesh(undefined, { ...options, code: [code, ...name === undefined ? [] : [name], ...words] }); return; }
      if (words.length) throw new Error(`mesh join takes one mesh: cns mesh join ${name} --via DEVICE.`);
      await (await meshCommands()).joinMesh(name, options);
    })).pipe(describe("Take part in a mesh: with its token and nothing else online, through a paired admin, or as a bot with a code", "With the mesh's join token, which cns mesh token NAME shows on the device that runs it:\n  cns mesh join --token - --name laptop      (paste the token; a mesh name, if given, is checked)\nNo other device need be online. This device reaches the members as they come online, and the\nadmin lists it the first time they meet. Through the admin, a device paired with this one:\n  cns mesh join home --via NAME              (the admin lists this device if it may use its shell)\nEither way, members may use all here unless --allow, or later cns mesh allow, says less.", "[options] [name]")),
    Command.make("allow", { name: meshName, grants: operands("grants", undefined, 1), options: { state: stateFlag() } },
      act(async ({ name, grants, options }) => { await (await meshCommands()).allowMembers(name, grants, options); })).pipe(
      describe("Set what every member of the mesh may use on this device; none takes it all away", "On the device that runs the mesh, it sets what the mesh's sandboxes (cns mesh token --reusable) may\nuse there, within each token's --limit; nothing until it is set. Members and bots reach that device\nthrough their pairings with it, which cns peer grant changes.")),
    Command.make("leave", { name: meshName, options: { state: stateFlag() } },
      act(async ({ name, options }) => { await (await meshCommands()).leaveMesh(name, options); })).pipe(
      describe("Forget the mesh and its members here; the device that runs it deletes it instead")),
    Command.make("delete", { name: meshName, options: { state: stateFlag() } },
      act(async ({ name, options }) => { await (await meshCommands()).deleteMesh(name, options); })).pipe(
      describe("Delete a mesh this device runs, once every other member has been removed from it", "Only the device that runs a mesh deletes it, and only when it is the last member: take the others\nout first with cns mesh remove NAME DEVICE..., which names them when any are left. Deleting\nforgets the mesh and its secrets here. Pairings made by hand stay.")),
    Command.make("list", {
      name: optionalOperand("name"),
      options: { json: toggle("json", "j", "Print a JSON array: { name, admin, version, issuedAt, allow, members: [{ name, fingerprint, admin, limit, secretsKey, announced }] } per mesh; on the admin, allow is what the mesh's sandboxes may use there; secretsKey is the endorsed key members seal to, announced the keys waiting for cns secret trust") },
    }, act(async ({ name, options }) => { (await meshCommands()).listMeshesCommand(name, options); })).pipe(describe("List this device's meshes and their members")),
    helpCommand(["cns", "mesh"]),
  ]));

  const secretCommands = () => import("./commands/secret-cli.js");
  const protectCommands = () => import("./commands/secret-protect.js");
  const secretOperands = { secret: operand("secret", "NAME, or MESH:NAME to say which mesh"), name: optionalOperand("name") };
  const secretDevice = (description: string) => text("device", "D", "name", description);
  const secret = Command.make("secret").pipe(describe("Keep secrets, such as API keys, that every member of a mesh can read, or one member only", [
      "laptop $ cns secret set OPENAI_API_KEY                       (asks for the value, hidden)",
      "laptop $ op read op://dev/npm/token | cns secret set home:NPM_TOKEN --device ci",
      "studio $ cns secret get OPENAI_API_KEY                       (prints the value)",
      "studio $ cns secret run --only OPENAI_API_KEY -- 'python agent.py'",
      "studio $ cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT -- gh pr list",
      "studio $ cns secret run --env-file .env.tpl -- ./server         (DATABASE_URL=cns://home/PROD_DB_URL)",
      "laptop $ cns run studio --secret OPENAI_API_KEY -- 'python agent.py'",
      "studio $ cns secret inject -i config.tpl -o config.json         ({{ cns://home/API_KEY }} in config.tpl)",
      "laptop $ cns secret import .env --only 'AWS_*'",
      "laptop $ cns secret send NPM_TOKEN                            (a code for a machine that is not paired)",
      "other  $ cns secret receive 42-orbit-canyon-velvet > token",
      "",
      "A secret is named NAME, or MESH:NAME to say which mesh. The mesh may be left out when it is",
      "clear: for get, rm, run and --secret, when one mesh holds the name; for set, when this device is",
      "in one mesh. When two meshes hold the name, the command stops and shows both ways to write it.",
      "MESH NAME as two words works as well.",
      "",
      "A secret set without --device reaches every member of the mesh, now and later, bots included;",
      "with --device, only that member and the device that set it can read it. On a device, get returns",
      "the one set for it alone before the mesh's. Values are never arguments, so they stay out of ps",
      "and shell history. Each device keeps its copies encrypted to its own key, and daemons pass them",
      "on over their encrypted links, sealed to each member that may read them. Only the device that set",
      "a secret changes or removes it. A member removed from the mesh drops its copies and gets no new",
      "versions, but keeps what it read.",
      "",
      "cns secret protect locks this device's copies with a second key, under a passphrase: reads then",
      "need cns secret unlock, and the daemon. cns secret status says whether they are locked. Members",
      "seal to the key the mesh's admin endorsed; cns secret trust DEVICE there endorses a changed one.",
    ].join("\n")), Command.withSubcommands([
    Command.make("set", {
      ...secretOperands,
      options: { device: secretDevice("Only this member, besides the device that sets it, may read it"), state: stateFlag() },
    }, act(async ({ secret: first, name: second, options }) => { await (await secretCommands()).setSecret(first, second, options); })).pipe(
      describe("Set or change a secret: the value comes from a hidden prompt, or from stdin", undefined, "[options] [MESH:]NAME")),
    Command.make("get", { ...secretOperands, options: { device: secretDevice("The one set for this member alone") } },
      act(async ({ secret: first, name: second, options }) => { await (await secretCommands()).getSecret(first, second, options); })).pipe(
      describe("Print a secret's value: the one set for this device alone, else the mesh's", undefined, "[options] [MESH:]NAME")),
    Command.make("run", {
      command: commandLine("command"),
      options: {
        only: list("only", "o", "names", "Set only these: NAME or MESH:NAME, separated by commas or given again"),
        exclude: list("exclude", "x", "names", "Set every secret but these"),
        env: list("env", "E", "VAR=VALUE", "Set the variable VAR, and no secret but the ones named so: to a literal, or to a mesh secret written cns://MESH/NAME; given again for more"),
        envFile: list("env-file", "F", "file", "Set the variables a file names, VAR=VALUE a line, values literal or cns://MESH/NAME; --env wins over it"),
        noMask: toggle("no-mask", "m", "Conceal nothing: the command gets this terminal, and prints the values as they are"),
      },
    }, act(async ({ command: words, options }, invocation) => {
      // As with cns run: the command follows the delimiter.
      if (invocation.rest === undefined || !words.length) throw new Error("secret run requires -- before its command: cns secret run -- command.");
      const command = words.join(" ");
      if (!command.trim() || command.length > 8192) throw new Error("Command must contain 1-8192 characters.");
      process.exitCode = await (await secretCommands()).runWithSecrets(command, options);
    })).pipe(describe("Run a command on this device with the secrets it reads as environment variables", [
      "Each secret this device reads becomes a variable of its own name, for this command only: the one",
      "set for this device alone before the mesh's. Without --only or --exclude, all of them. A name that",
      "two meshes hold stops the command until --only MESH:NAME picks one or --exclude MESH:NAME leaves",
      "one out. Everything after -- is the command, in this device's shell syntax, with the rules of",
      "cns run: Bash (PowerShell on Windows) runs it, several words are joined with spaces, and one",
      "quoted string reaches the shell unchanged, so quote $NAME to have it read there and not here.",
      "As the words are joined, the shell also reads a word that holds spaces or shell characters, such as",
      "a file name from a script: quote it for the shell, as over ssh.",
      "The command gets this terminal or these pipes as its input, and cns exits with its status.",
      "Each secret's value it was given is concealed in what it prints: cns replaces it, its URL-encoded",
      "and its base64 forms with <concealed by cns> on stdout and stderr, however the output is cut. For",
      "that the command's stdout and stderr are pipes, not this terminal, so programs may print without",
      "colors or progress bars; text that could be the start of a value waits until more output or the",
      "command's end shows what it is. A value under 4 bytes is not concealed, and cns says so on stderr.",
      "cns secret run ends when the command's output closes, so a program it leaves running in the",
      "background keeps it waiting: send that program's output elsewhere. --no-mask gives the command this",
      "terminal and conceals nothing. Concealing stops accidents, such as a verbose log or a stack trace; a",
      "command that means to show a value can, by spelling it another way.",
      "Every member of a mesh can set a secret of any name. Without --only, a variable that tells programs",
      "what to run or where to connect, such as PATH, BASH_ENV, NODE_OPTIONS or HTTPS_PROXY, stops the",
      "command when another device set it: name it with --only, or leave it out with --exclude. cns cannot",
      "know every program's variables, so use --only when a mesh has members you would not let run commands",
      "here.",
      "--env VAR=VALUE and --env-file FILE name the variables instead, and the command gets those and no",
      "other secret: a value is a literal, or cns://MESH/NAME for a mesh secret, under any variable's name.",
      "An env file has VAR=VALUE lines, # comments and blank lines, an optional export, and values bare or",
      "in single or double quotes; nothing in it is expanded or run, so $(...) and ${...} stay as they are.",
      "Files are read in order, then --env, and a later binding of a variable wins. Every reference is",
      "resolved before the command starts: if one does not, nothing starts, the message names it, and cns",
      "exits with status 2. They do not go with --only or --exclude. Only the references' values are",
      "concealed: a variable whose last binding is a literal, such as LOG_LEVEL=debug, is shown as printed.",
      "Examples: cns secret run -- ./deploy.sh   cns secret run --only NPM_TOKEN -- npm publish --verbose",
      "          cns secret run --exclude work:API_KEY -- 'terraform plan | tee plan.txt'",
      "          cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT -- gh pr list",
      "          cns secret run --env-file .env.tpl --env LOG_LEVEL=debug -- ./server",
      "          cns secret run --no-mask --only DB_URL -- psql",
    ].join("\n"), "[options] -- <command...>")),
    Command.make("inject", {
      options: {
        input: text("input", "i", "template", "The template: a file in which each {{ cns://MESH/NAME }} becomes that secret's value"),
        output: text("output", "o", "file", "Write the result to this file, private to you, in place of stdout"),
        force: toggle("force", "F", "Replace the file even when inject did not write it, or it changed since"),
      },
    }, act(async ({ options }) => { const { injectSecrets } = await import("./commands/secret-inject.js"); await injectSecrets(options); })).pipe(
      describe("Fill a template's {{ cns://MESH/NAME }} with mesh secrets, to stdout or to a private file", [
        "Each {{ cns://MESH/NAME }} in the template, with or without spaces inside the braces, becomes the",
        "value of the secret NAME in the mesh MESH, as it is: nothing is quoted or escaped. The rest of the",
        "template is kept byte for byte. Every reference is resolved before anything is written: if one does",
        "not, nothing is written, the message names it, and cns exits with status 2.",
        "Without -o, the result goes to stdout. With -o FILE, it goes to a temporary file in FILE's folder,",
        "readable by you alone (mode 0600; on Windows, an ACL for your user), flushed to the disk, and then",
        "renamed over FILE in one step, so FILE is never seen half written. A temporary file left by a run",
        "that was killed is removed by the next run. cns notes what it wrote; an existing FILE is replaced",
        "only when cns secret inject wrote it and it has not changed since, else nothing is written and",
        "the message says why. --force replaces it all the same.",
        "Examples: cns secret inject -i config.tpl -o config.json    cns secret inject -i .npmrc.tpl > .npmrc",
      ].join("\n"), "-i <template> [-o <file>] [options]")),
    Command.make("import", {
      file: operand("file", "An env file: VAR=VALUE lines"),
      options: {
        mesh: text("mesh", "m", "mesh", "The mesh to set them in (default: the only mesh this device is in)"),
        only: list("only", "o", "patterns", "Import only these variables: names, or patterns with * and ?, such as 'AWS_*', separated by commas or given again"),
        exclude: list("exclude", "x", "patterns", "Leave these variables out"),
        device: secretDevice("Only this member, besides this device, may read them"),
        state: stateFlag(),
      },
    }, act(async ({ file, options }) => { const { importSecrets } = await import("./commands/secret-import.js"); await importSecrets(file, options); })).pipe(
      describe("Set one secret for each variable of an env file; the file is not changed", [
        "Each VAR=VALUE of the file becomes the secret VAR, as cns secret set would set it, in the mesh",
        "--mesh names or the only one this device is in. The file is read as --env-file reads one: nothing",
        "in it is expanded or run. A variable given twice is set to its last value. Names and a count are",
        "printed, never a value. A variable that cns secret set would refuse, such as a name that is not a",
        "secret's name, an empty value or a secret another member set, is named on stderr and left out; the",
        "others are set, and cns exits with status 1.",
        "Examples: cns secret import .env    cns secret import .env --only 'AWS_*' --mesh home",
      ].join("\n"), "<file> [options]")),
    Command.make("list", {
      mesh: optionalOperand("mesh"),
      options: {
        json: toggle("json", "j", "Print a JSON array: { mesh, name, for, setBy, version, setAt } per secret; for is null for the whole mesh"),
        olderThan: text("older-than", "o", "age", "Only the secrets set longer ago than this, such as 90d or 12h (s, m, h or d): the ones to rotate"),
      },
    }, act(async ({ mesh, options }) => { await (await secretCommands()).listSecrets(mesh, options); })).pipe(
      describe("List the secrets this device can read, by name; never their values")),
    Command.make("rm", {
      ...secretOperands,
      options: { device: secretDevice("The one set for this member alone"), state: stateFlag() },
    }, act(async ({ secret: first, name: second, options }) => { await (await secretCommands()).removeSecret(first, second, options); })).pipe(
      describe("Remove a secret this device set, from every member", undefined, "[options] [MESH:]NAME")),
    Command.make("protect", {
      options: {
        keyEnv: toggle("key-env", "k", "Print the key's private half once instead, for the daemon's CNS_SECRETS_KEY, with no passphrase"),
        reset: toggle("reset", "r", "Make a new key, for a forgotten passphrase: what was sealed to the old one is dropped"),
        state: stateFlag(),
      },
    }, act(async ({ options }) => { await (await protectCommands()).protectSecrets(options); })).pipe(
      describe("Lock this device's secrets with a second key, kept under a passphrase", [
        "Seals every secret on this device to a second key, whose private half is kept under a passphrase,",
        "the passphrase read from a hidden prompt (twice) or from the first line of stdin. Reading a value",
        "then needs the device unlocked: cns secret unlock hands the opened key to the daemon, for 8 hours",
        "by default. While locked, the daemon still stores what arrives and checks the rest at the next unlock.",
        "With --key-env, no passphrase: the private half is printed once, for CNS_SECRETS_KEY=... cns up,",
        "for a machine nobody types at. It protects against someone who copies the configuration folder",
        "while locked; not against someone who controls this account while unlocked. If you forget the",
        "passphrase, --reset makes a new key: secrets other devices also read come again from them, and",
        "those only this device reads are lost, which it names first. A protect that stops halfway goes on",
        "when run again.",
        "The device announces its key to the members of its meshes. Each mesh's admin endorses the first key",
        "by itself, and members then seal what they send it to that key, so someone holding a copy of its",
        "identity key is sent nothing they can open. After --reset, the new key waits for a person on the",
        "admin: cns secret trust DEVICE there; until then members seal to the old one. protect says which",
        "members run a cns that seals to the identity key still.",
      ].join("\n"))),
    Command.make("unlock", {
      options: { for: text("for", "f", "time", "How long, such as 30m, 8h or 2d (default 8h; at most 7d)"), state: stateFlag() },
    }, act(async ({ options }) => { await (await protectCommands()).unlockSecrets(options); })).pipe(
      describe("Let the daemon read this device's secrets for a while: asks for the passphrase", [
        "The passphrase comes from a hidden prompt, or the first line of stdin. The daemon holds the opened",
        "key in memory for --for, then wipes it; cns secret lock and stopping the daemon wipe it sooner.",
        "Unlocking again starts the time again; a passphrase device restarts locked. With the key in",
        "CNS_SECRETS_KEY, the daemon started with it is unlocked while it runs, and hands the key on, for the",
        "rest of its unlock, to the daemon its own restarts and upgrades start; a stop or a reboot does not.",
        "unlock reads the variable from this command's environment.",
      ].join("\n"))),
    Command.make("lock", { options: { state: stateFlag() } },
      act(async ({ options }) => { await (await protectCommands()).lockSecrets(options); })).pipe(
      describe("Wipe the key the daemon holds now, until the next cns secret unlock")),
    Command.make("unprotect", { options: { state: stateFlag() } },
      act(async ({ options }) => { await (await protectCommands()).unprotectSecrets(options); })).pipe(
      describe("Seal this device's secrets to its identity key again and delete the second key; needs it unlocked", [
        "Needs the device unlocked. Members go on sealing what they send it to the key the mesh's admin",
        "endorsed, which this device no longer has, until a person runs cns secret trust DEVICE on the admin.",
      ].join("\n"))),
    Command.make("status", { options: { json: toggle("json", "j", "Print JSON: { protected, phase, key, publicKey, from, daemon, unlocked, until, waiting }"), state: stateFlag() } },
      act(async ({ options }) => { await (await protectCommands()).secretsStatus(options); })).pipe(
      describe("Show whether this device's secrets are protected, and locked or unlocked until when")),
    Command.make("trust", {
      device: operand("device", "The member, by this device's name for it or the mesh's"),
      options: {
        key: text("key", "k", "fingerprint", "Trust this key without asking: the fingerprint cns secret status shows on the device, its full key, or none"),
        state: stateFlag(),
      },
    }, act(async ({ device, options }) => { const { trustSecretsKey } = await import("./commands/secret-trust.js"); await trustSecretsKey(device, options); })).pipe(
      describe("On a mesh's admin device: let members seal to the new secrets key a member announced", [
        "Other members seal what they send a protected device to its secrets key, the one the mesh's admin",
        "device endorsed. The admin endorses the first key a device announces by itself. Any later change,",
        "a new key after cns secret protect --reset or none after cns secret unprotect, waits for this",
        "command, on the admin: it shows the key endorsed and the one announced, and asks. Compare the",
        "fingerprint with the one cns secret status shows on the device in your hands, and trust only that:",
        "whoever copied the device's identity key can announce a key of their own, and members would seal",
        "to it. Until then members seal to the key endorsed before. Members hear of the new endorsement",
        "from the admin or any member that has, and never take an older one back. In every mesh this",
        "device runs that lists DEVICE. Without a terminal, or when several keys were announced, --key",
        "names the one to trust; it also names a key trusted before and replaced, to undo a mistaken trust.",
        "Example: cns secret trust laptop    cns secret trust laptop --key 'b803 5a1e c44d'",
      ].join("\n"), "[options] <device>")),
    Command.make("send", {
      secret: operand("secret", "NAME, or MESH:NAME to say which mesh"),
      options: { expires: text("expires", "e", "minutes", "How long the code works (default: 10, at most 60)") },
    }, act(async ({ secret: name, options }) => { await (await import("./commands/secret-send.js")).sendSecret(name, options); })).pipe(
      describe("Hand a secret to a machine that is not paired: show a code that works once, and wait", [
        "On this device:        cns secret send NPM_TOKEN                     (shows a code and waits)",
        "On the other machine:  cns secret receive 42-orbit-canyon-velvet > token",
        "The other machine needs cns, not a pairing or a mesh. The code goes through the relay built into",
        "cns, which cannot read the value; the first four letters of each word are enough. The value",
        "leaves this device once, sealed for the machine that typed the code, and the code is spent as it",
        "leaves: if that connection is cut then, run cns secret send again for a new code. Three failed",
        "tries end the offer, whatever failed: a wrong code, or an exchange cut off or garbled. So do",
        "--expires (10 minutes by default), Ctrl-C and cns stopping. Nothing is saved on either side: this",
        "device holds the value in memory while it waits, and wipes it as the offer ends. It says when the",
        "value left, when a try failed and how many are left, and why the offer ended.",
        "Exit 0 once the value left; 3 when the offer ended unused; 130 on Ctrl-C.",
      ].join("\n"), "[options] [MESH:]NAME")),
    Command.make("receive", {
      code: operands("code", "The code cns secret send shows, such as 42-orbit-canyon-velvet", 1),
      options: { output: text("output", "o", "file", "Write the value to this new file, readable only by you, instead of stdout; an existing file is never replaced") },
    }, act(async ({ code, options }) => { await (await import("./commands/secret-send.js")).receiveSecretByCode(code, options); })).pipe(
      describe("Take the secret behind a code from cns secret send, on any machine with cns, paired or not", [
        "Writes the value to stdout as it is, with a line break only at a terminal, or with -o to a new file",
        "that only you can read. Nothing else is saved here: no pairing, no identity. The sender sees when",
        "it arrived. A wrong code, or an exchange cut off, costs one of the code's three tries.",
        "Exit 0 when the value arrived; 3 when the code was wrong, used, expired or ended; 1 when the relay",
        "cannot be reached or another machine is using the code right now (try again).",
      ].join("\n"), "[options] <code...>")),
    helpCommand(["cns", "secret"]),
  ]));

  const skillCommands = () => import("./commands/skills-cli.js");
  const skill = operand("skill", "NAME, the newest copy, or DEVICE:NAME for that paired device's");
  const skills = Command.make("skills").pipe(describe("Agent skills from ~/.agents/skills on this device and every paired device, as one set", [
      "laptop $ cns skills list                          (every skill, the newest copy of each)",
      "laptop $ cns skills load pdf                      (prints the newest pdf skill's SKILL.md)",
      "laptop $ cns skills load studio:pdf               (studio's own copy)",
      "laptop $ cns skills ls pdf; cns skills cat pdf scripts/fill.py",
      "laptop $ cns skills rg -i 'invoice'",
      "laptop $ cns skills sync pdf                      (copies it into this device's ~/.agents/skills)",
      "laptop $ cns skills sync --to studio: pdf         (into studio's ~/.agents/skills)",
      "",
      "A skill is a directory in ~/.agents/skills that holds a SKILL.md; its name is the directory's.",
      "Each device keeps its own. Where several hold a skill of the same name, the one modified last",
      "wins: the copy whose newest file is newest, compared in UTC to the second, with this device first",
      "on a tie. NAME is that copy; DEVICE:NAME is the paired device's own. Hidden files, such as .git",
      "or .env, are not part of a skill, and a link is followed only to a file inside its skill.",
      "",
      "A paired device is read when it grants this one skills (read-only, its skills alone) or files:",
      "on it, run cns peer grant NAME skills. Devices that do not, or do not answer within 10 seconds,",
      "are named on stderr. sync keeps each file's modification time, so a copy ties with its source",
      "rather than looking newer, and needs the files grant on a paired device it copies to.",
    ].join("\n")), Command.withSubcommands([
    Command.make("list", {
      json: toggle("json", "j", "Print { skills: [{ name, device, modified, description, copies: [{ device, modified }] }], devices: [{ device, state, reason }] }; device is null for this device"),
    }, act(async (options) => { process.exitCode = await (await skillCommands()).listCommand(options); })).pipe(
      describe("List every skill once, from the device with its newest copy")),
    Command.make("load", { skill }, act(async ({ skill: target }) => { await (await skillCommands()).loadCommand(target); })).pipe(
      describe("Print a skill's SKILL.md; stderr says where it came from and names its other files", undefined, "[DEVICE:]NAME")),
    Command.make("ls", { skill }, act(async ({ skill: target }) => { await (await skillCommands()).lsCommand(target); })).pipe(
      describe("List a skill's files, with their sizes and modification times", undefined, "[DEVICE:]NAME")),
    Command.make("cat", { skill, files: operands("files", "Paths inside the skill, such as references/api.md", 1) },
      act(async ({ skill: target, files }) => { await (await skillCommands()).catCommand(target, files); })).pipe(
      describe("Print files of a skill", undefined, "[DEVICE:]NAME FILE...")),
    Command.make("rg", {
      pattern: operand("pattern", "A JavaScript regular expression"),
      skills: operands("skills", "The skills to search; without any, the newest copy of every skill"),
      options: { ignoreCase: toggle("ignore-case", "i", "Match letters in either case") },
    }, act(async ({ pattern, skills: targets, options }) => { process.exitCode = await (await skillCommands()).rgCommand(pattern, targets, options); })).pipe(
      describe("Print the lines of skills' files that match a pattern, as NAME/FILE:LINE:TEXT; exit 1 when none match", undefined, "[options] PATTERN [[DEVICE:]NAME...]")),
    Command.make("sync", {
      skills: operands("skills", "NAME, the newest copy, or DEVICE:NAME for that paired device's", 1),
      options: { to: text("to", "t", "[device:]path", "Copy into this directory instead: on a paired device as DEVICE:PATH, or DEVICE: for its ~/.agents/skills") },
    }, act(async ({ skills: targets, options }) => { await (await skillCommands()).syncCommand(targets, options); })).pipe(
      describe("Copy skills into this device's ~/.agents/skills, or to --to, keeping their files' times", "Each skill goes to PATH/NAME. Its files replace files of the same name there, and other files\nthere are kept. A PATH/NAME that is not a skill (it has no SKILL.md) is never copied over.", "[options] [DEVICE:]NAME...")),
    helpCommand(["cns", "skills"]),
  ]));

  const gatewayCommands = () => import("./commands/gateway.js");
  /** What every cns gateway command takes. */
  const gatewayOptions = {
    url: text("url", "u", "url", "The gateway's address (default: CNS_GATEWAY, else https://gateway.cns.nothuman.work)"),
    json: toggle("json", "j", "Print the answer as JSON"),
  };
  const gateway = Command.make("gateway").pipe(describe("Administer the gateway that lets Claude's connectors reach devices paired with it", "The gateway is a Cloudflare Worker you deploy (gateway/README.md). Commands are signed with this\ndevice's identity, which the gateway accepts when its public key is in the gateway's OWNER_KEYS.\nThe gateway's address is CNS_GATEWAY, or --url, or https://gateway.cns.nothuman.work."), Command.withSubcommands([
    Command.make("status", gatewayOptions, act(async (options) => { await (await gatewayCommands()).status(options); })).pipe(
      describe("Show the gateway's fingerprint, devices, approved connectors and approvals waiting")),
    Command.make("pair", {
      code: operands("code", undefined, 1),
      options: {
        ...gatewayOptions,
        name: text("name", "n", "name", "The gateway's name for the device (default: the name it suggests)"),
        request: text("request", "r", "grants", "What the gateway asks to use there: all, shell, files, sessions, or permissions (default: all)"),
      },
    }, act(async ({ code, options }) => { await (await gatewayCommands()).pair(code, options); })).pipe(
      describe("Pair the gateway with the device showing this code, or that printed this cns1: invite (cns pair there)", "On the device: cns pair; it shows a code and asks before saving, showing the gateway's\nfingerprint and what it requests. Compare the fingerprint with cns gateway status. The\ndevice grants at most what was requested; cns pair --grant files there grants less.")),
    Command.make("remove", {
      name: optionalOperand("name", "The device's name at the gateway, or --device"),
      options: { ...gatewayOptions, device: deviceFlag("The device, in place of the NAME argument") },
    }, act(async ({ name, options: given }) => {
      const { device, after, options } = paired("gateway remove", "NAME", [name], given);
      once("gateway remove", "NAME", after);
      await (await gatewayCommands()).remove(device, options);
    })).pipe(describe("Forget a device: no connector reaches it from now on", undefined, "[options] <name>")),
    Command.make("approve", {
      code: operand("code"),
      options: {
        ...gatewayOptions,
        devices: text("devices", "d", "names", "The devices it may reach, comma-separated, or all: every one paired with the gateway, now and later (default: all)"),
        tools: text("tools", "t", "tools", "The tools it may use, comma-separated, read (look only) or all (default: all)"),
        yes: toggle("yes", "y", "Approve without asking, after checking the details it prints"),
      },
    }, act(async ({ code, options }) => { await (await gatewayCommands()).approve(code, options); })).pipe(
      describe("Approve a connector that is waiting with this code on its sign-in page")),
    Command.make("deny", { code: operand("code"), options: gatewayOptions },
      act(async ({ code, options }) => { await (await gatewayCommands()).deny(code, options); })).pipe(describe("Decline a connector that is waiting with this code")),
    Command.make("grants", gatewayOptions, act(async (options) => { await (await gatewayCommands()).grants(options); })).pipe(describe("List approved connectors")),
    Command.make("revoke", { id: operand("id"), options: gatewayOptions },
      act(async ({ id, options }) => { await (await gatewayCommands()).revoke(id, options); })).pipe(
      describe("Revoke an approved connector at once, by the ID cns gateway grants shows")),
    Command.make("log", { ...gatewayOptions, limit: text("limit", "l", "n", "How many entries (default: 50, at most 1000)") },
      act(async (options) => { await (await gatewayCommands()).log(options); })).pipe(
      describe("Show the newest tool calls connectors made: when, which device, which tool, the command or path")),
    helpCommand(["cns", "gateway"]),
  ]));

  const pair = Command.make("pair", {
    code: operands("code", "The code the other device shows, such as 42-orbit-canyon-velvet, or a cns1:... invite"),
    options: {
      name: text("name", "n", "name", "Save the other device under this name"),
      request: text("request", "r", "grants", "With an invite: what to ask for on the other device: all, shell, files, sessions, or permissions (default: all)"),
      grant: text("grant", "g", "grants", "What the other device may do here: all, none, shell, files, sessions, or permissions (default: all). Without --grant either side asks, and Enter or --yes answers all; the inviting device grants at most what was requested"),
      expires: text("expires", "e", "minutes", "How long a code or invite stays valid (default: 5)"),
      long: toggle("long", "l", "Print a cns1: invite to paste instead of a code, for pairing without the relay or from scripts"),
      yes: toggle("yes", "y", "Pair without asking; for scripts, after comparing fingerprints yourself"),
      state: stateFlag(),
    },
  }, act(async ({ code, options }) => { const { pair } = await import("./commands/pairing-cli.js"); await pair(code.length ? code : undefined, options); })).pipe(
    describe("Pair this device with another: show a pairing code, or type the code the other device shows", "On the device you want to reach:  cns pair                        (shows a code and waits)\nOn the other device:              cns pair 42-orbit-canyon-velvet\nThe code works once, through the relay built into cns; the first four letters of each word are\nenough. Three wrong tries end it. Without the relay, cns pair --long prints an invite to paste\nwith cns pair 'cns1:...'. Both sides show the other's fingerprint and ask before saving anything."));

  const serve = Command.make("serve", {
    expires: text("expires", "e", "minutes", "How long the code stays valid (default: 5, at most 60)"),
    long: toggle("long", "l", "Print the whole cnsrun1: code to paste instead of a short one, for use without the relay or from scripts"),
    yes: toggle("yes", "y", "Run the command without asking: whoever has the code runs what they choose"),
    state: stateFlag(),
  }, act(async (options) => { const { serve } = await import("./commands/one-off-cli.js"); await serve(options); })).pipe(
    describe("Let one device that is not paired with this one run one command here, by a code that works once", [
      "On this device:          cns serve                                      (shows a code and waits)",
      "On the other device:     cns run 42-orbit-canyon-velvet -- uname -a",
      "cns serve shows the other device's fingerprint and the command, and asks before running it as",
      "your user, in your shell, from your home folder unless --cwd says otherwise. Output, input and",
      "the exit status reach the other device as with cns run. Then cns serve says how it ended and",
      "exits. Nothing is saved on either device: no pairing, no grant.",
      "The code works for one command, while cns serve waits, for 5 minutes unless --expires says",
      "otherwise. Three wrong tries, Ctrl-C or a declined command end it; Ctrl-C also ends a command",
      "that is running. The short code goes through the relay built into cns, which cannot read the",
      "command or its output. Without the relay, cns serve --long prints a whole code to paste with",
      "cns run 'cnsrun1:...' -- command. cns serve uses this device's daemon, and starts it if needed.",
      "Exit 0 once the command ran, whatever its status; 3 when the code ended unused or was declined.",
    ].join("\n")));

  const devices = Command.make("peers", { json: toggle("json", "j", "Print the list as JSON"), state: stateFlag() },
    act(async (options) => { const { peers } = await import("./commands/pairing-cli.js"); await peers(options); })).pipe(describe("List paired devices with their status", [
      "MESH shows the mesh a member is known through. SECRETS KEY, shown once a member is protected, is the",
      "fingerprint of the secrets key its mesh's admin endorsed, which this device seals that member's",
      "secrets to; \"-\" is its identity key.",
    ].join("\n")));

  const audit = Command.make("audit", {
    peer: text("peer", "p", "name", "Only what this paired device did: its name here, or its fingerprint"),
    since: text("since", "t", "time", "Only what happened since then: a time ago such as 30m, 2h or 7d, or a date such as 2026-11-28"),
    limit: text("limit", "l", "n", "How many entries, newest first (default: 50)"),
    follow: toggle("follow", "f", "Print the entries oldest first, then each new one as the daemon writes it, until Ctrl-C"),
    secrets: toggle("secrets", "s", "Only the reads of secrets' values on this device: when, which secret, and what asked for it"),
    json: toggle("json", "j", "Print a JSON array, newest first: { start, end, phase, id, peer, fingerprint, action, target, mesh, purpose, callers, cwd, command, secrets, variables, exitCode, signal, timedOut, outcome, reason, error } per entry, each field only when it applies; with --follow, one entry per line, oldest first"),
  }, act(async (options) => { const { audit } = await import("./commands/audit-cli.js"); await audit(options); })).pipe(
    describe("Show what paired devices did on this device: the commands, terminals, sessions, files and skills they used, and each read of a secret here", [
      "The daemon appends a line to audit.log in ~/.cns (or CNS_CONFIG_DIR) for each command and terminal a",
      "paired device runs here, each named session it starts, attaches to or kills and each one's end, each",
      "file it reads or writes, each skill file it reads, and refusals. A command or terminal gets a line as",
      "it starts and one as it ends, with its exit status; this shows them once, as \"no end recorded\" while",
      "it runs or when the daemon stopped before it ended. A program's line names the mesh secrets it got",
      "here (secrets) and the variables the device gave it (variables), such as a --secret from cns run;",
      "never their values. File contents and typed keys never appear either. The daemon's own upgrades",
      "(cns upgrade --auto) are there too, as the action upgrade by this device, with their outcome.",
      "Each read of a secret's value here (cns secret get, run, inject, send, cns run --secret, a paired",
      "device's program) is there as secret.read by this device, written before the value is read: when",
      "the log cannot take it, the read fails. It names the secret, what read it for, and the processes",
      "that asked (callers: names and pids, as the system gives them), never the value. Its result is",
      "released or refused; \"may have been released\" when only its start was written. --secrets shows these.",
      "Past 10 MB the log moves to audit.log.1, so the two hold at most 20 MB. Only your user can read them.",
      "With --follow, a command's line as it starts says started, and its line as it ends follows later.",
      "Piped into head or grep -m1, --follow ends only when the next entry is written, not when they exit.",
      "Another device's log: cns run studio -- cns audit --since 1d",
      "Or as it is written there, until Ctrl-C: cns run studio -- cns audit --follow",
    ].join("\n")));

  const queued = { id: optionalOperand("id", "A queued command's ID, or a job's, as cns run printed it"), options: { json: toggle("json", "j", "Print them as JSON; with a command's ID, that one with its output"), state: stateFlag() } };
  const queueList = act<{ id: string | undefined; options: { state: string | undefined; json: boolean | undefined } }>(async ({ id, options }) => {
    const { queueList } = await import("./commands/queue-cli.js"); await queueList(id, options);
  });
  // cns queue and cns queue ID are cns queue list and cns queue list ID.
  const queue = Command.make("queue", queued, queueList).pipe(
    describe("List the commands cns run --when-online and --at queued on this device's daemon, and how each ended; or cancel one", "cns queue lists them, cns queue ID shows one with its output, and cns queue JOB shows a job's commands, one line per device, as cns queue list does (see its --help)."),
    Command.withSubcommands([
      Command.make("list", queued, queueList).pipe(describe("List queued commands, waiting and finished; with an ID, show that one with its output, or with a job's ID, how it ended on each device", [
      "This device's daemon (cns up) keeps the commands that cns run --when-online and --at queue, in",
      "~/.cns/queue, and runs each once its link to the device is up and its time has come, one at a",
      "time per device, as the device's grants are then. STATUS is waiting, running, exit N, timed out,",
      "failed (the device refused it), interrupted (the link or this daemon stopped while it ran; it is",
      "never run twice) or cancelled (also when the device was removed, or paired again as another",
      "device). The last 64 KiB of each stream is kept. At most 100 wait at once; finished ones are",
      "kept for 7 days, at most 100. cns queue ID shows that one too.",
      "cns run with several devices, or --all, queues the command once for each device as one job, with",
      "an ID of its own: j and 7 more characters, which no command's ID is. The JOB column then says which",
      "commands are in a job, and cns queue JOB prints one line per device with how each ended.",
      "--json prints the commands as kept, as [{ id, job?, key?, device, publicKey, command, cwd?,",
      "timeoutMs?, at?, queuedAt, state, status, startedAt?, endedAt?, exitCode?, timedOut?, note? }]:",
      "status is the STATUS column, and times are milliseconds since the epoch. With a command's ID it",
      "prints that one object, with stdout, stderr, and stdoutCut and stderrCut, true when only the",
      "stream's last 64 KiB were kept.",
    ].join("\n"))),
      Command.make("cancel", { id: operand("id", "The queued command's ID, or a job's, as cns run printed it"), options: { state: stateFlag() } },
        act(async ({ id, options }) => { const { queueCancel } = await import("./commands/queue-cli.js"); await queueCancel(id, options); })).pipe(
        describe("Cancel a queued command; one that is running is ended on its device", "With a job's ID, each of its commands that has not ended is cancelled as one is, and those that\nhave ended are left as they are; one line per device says which. Exit 1 when none was left to cancel.")),
      helpCommand(["cns", "queue"]),
    ]));

  const status = Command.make("status", { json: toggle("json", "j", "Print the status as JSON"), state: stateFlag() },
    act(async (options) => { const { status } = await import("./commands/pairing-cli.js"); await status(options); })).pipe(
    describe("Show this device's identity, its daemon and its links"));

  const doctor = Command.make("doctor", {
    name: optionalOperand("name", "A paired device's name; without one, check this device"),
    options: {
      device: deviceFlag("The paired device to check, in place of the NAME argument"),
      json: toggle("json", "j", "Print the report as JSON"),
      state: stateFlag(),
      fix: toggle("fix", "f", "Without NAME: also make the safe fixes, and say each one"),
      dryRun: toggle("dry-run", "n", "With --fix: say what it would change, changing nothing"),
    },
  }, act(async ({ name, options: { device, ...options } }) => { const { doctor } = await import("./commands/pairing-cli.js"); await doctor(oneDevice("doctor", name, device), options); })).pipe(
    describe("Check this device (identity, daemon, relay, addresses), or how it reaches a paired device: each saved address, authentication and grants", [
      "With NAME: exit 0 when an address answered as the paired device, 3 when it answered as another device or refused the pairing, 5 when none answered or none is saved.",
      "Without: exit 0 when paired devices can reach this device (warnings, such as only private addresses, do not change it), 3 when the daemon runs as another identity, 5 when there is no identity, no paired daemon or no address.",
      "",
      "--fix makes only these fixes, which are harmless to repeat: it restarts a daemon that runs an older cns, as cns daemon",
      "restart does, where that starts this cns and ends no named session; and it removes the state file a crashed daemon left.",
      "Anything else it finds, such as a systemd drop-in that pins another cns, a nix profile install ahead on PATH, a service",
      "manager cns did not install or lingering off, it prints with the command to run. Another device: cns run DEVICE -- cns doctor --fix",
    ].join("\n")));

  const upgrade = Command.make("upgrade", {
    name: optionalOperand("device", "A paired device's name; without one, --all"),
    options: {
      device: deviceFlag("The paired device, in place of the DEVICE argument"),
      all: toggle("all", "a", "Every paired device"),
      dryRun: toggle("dry-run", "n", "Show what each device runs and what would run there, and whether it upgrades itself, changing nothing"),
      endSessions: toggle("end-sessions", "E", "Upgrade a device even though restarting its daemon ends its named sessions"),
      auto: choice("auto", "A", "mode", ["on", "off", "status"], "This device only: on lets its daemon upgrade cns itself once a day, off stops it (the default), status shows the setting and the last check"),
      state: stateFlag("With --auto: the local daemon's state file"),
    },
  }, act(async ({ name, options: { device, auto, state, ...options } }) => {
    if (auto !== undefined) {
      if (name !== undefined || device !== undefined || options.all) throw new Error(`cns upgrade --auto is for this device alone. On another one, run it there: cns run ${name ?? device ?? "DEVICE"} -- cns upgrade --auto ${auto}`);
      if (options.dryRun || options.endSessions) throw new Error(`--auto takes neither --dry-run nor --end-sessions: run cns upgrade --auto ${auto} alone.`);
      const { autoUpgrade } = await import("./commands/auto-upgrade-cli.js");
      process.exitCode = await autoUpgrade(auto, { state });
      return;
    }
    if (state !== undefined) throw new Error("--state goes with --auto, for this device's daemon: cns upgrade --auto status --state FILE.");
    const { upgrade } = await import("./commands/upgrade.js");
    process.exitCode = await upgrade(oneDevice("upgrade", name, device), options);
  })).pipe(describe("Upgrade cns on a paired device, or on every one, to the latest release, and restart its daemon on it; or let this device's daemon upgrade itself daily (--auto)", [
      "Each device is upgraded through the shell grant it gives this one, with the commands cns run would",
      "run there. A cns that mise installed gets the release by its exact version (mise use -g",
      "github:thehumanworks/capnshell@VERSION, or the tool alias mise's config gives it there, which pins",
      "it in mise's global config); then the new cns restarts the daemon in a process of its own, as cns",
      "daemon restart does, or with cns up --install where a service still runs the old cns, so the device",
      "keeps a daemon. Its named sessions outlive the restart, except where the daemon runs them itself",
      "(Windows, an older cns, or a systemd unit without KillMode=process); such a device with any, or",
      "whose cns is too old to say, is left as it is unless --end-sessions. So is a device whose cns Nix",
      "manages, or that was installed another way; the report says what to run there.",
      "The report has one line per device: upgraded, already current, needs a manual step, or unreachable,",
      "with what to run later. Exit 1 when a device did not answer or a step failed there, else 4 when a",
      "device needs a manual step, else 0, also for a --dry-run whose plans would all go ahead.",
      "",
      "--auto on: once a day between 03:00 and 05:00 here (or, for a device asleep then, within an hour",
      "of waking once a day has passed), this device's daemon learns the latest release and, when it is",
      "newer, takes these same steps on itself, with the mise on its PATH. It never restarts while named",
      "sessions are open that the restart would end, and tries again the next day; it does not try a",
      "release again that the daemon failed to come back on. Nix and other installs are left alone. Off",
      "by default, per device; another one: cns run DEVICE -- cns upgrade --auto on. Each check goes to",
      "cns audit; --auto status says how the last one went. It undoes a downgrade: turn it off first.",
    ].join("\n")));

  const wake = Command.make("wake", {
    name: optionalOperand("device", "A paired device's name"),
    options: {
      device: deviceFlag("The paired device to wake, in place of the DEVICE argument"),
      via: text("via", "v", "device", "Only this paired device sends the packet, through the shell grant it gives this one (default: this device and each paired device known to be on DEVICE's network)"),
      mac: text("mac", "m", "mac", "Send the packet from this device for the network card with this MAC address, in place of DEVICE; each sender runs this"),
      address: text("address", "a", "ip", "With --mac: the card's IPv4 address, so the packet goes to the network here that holds it"),
    },
  }, act(async ({ name, options: { device, ...options } }) => {
    const { wake } = await import("./commands/wake.js");
    process.exitCode = await wake(oneDevice("wake", name, device), options);
  })).pipe(describe("Wake a sleeping paired device: this device, or a paired one on its network, sends it a Wake-on-LAN packet", [
      "Daemons tell paired devices their network cards over their links, and each device keeps the last",
      "it heard, so it knows them once a device sleeps. cns wake DEVICE sends the packet from this device",
      "when it is on one of DEVICE's networks, and asks each paired device that said it is on one to send",
      "it too, by running cns wake --mac there through the shell grant it gives this one, as cns run would.",
      "A packet goes to UDP port 9 at the network's broadcast address and at 255.255.255.255, so it does",
      "not cross a router. DEVICE must have Wake-on-LAN turned on, which most machines allow only on a",
      "wired card. Exit 0 when a packet went out, 4 when each sender refused this device, else 1.",
      "cns run, cp, shell and forward do this themselves for a device that does not answer, through this",
      "device or one that grants this one shell, and wait up to 30 seconds for it; --no-wake skips it.",
      "Examples: cns wake studio    cns wake studio --via nas    cns wake --mac 3c:22:fb:12:34:56",
    ].join("\n")));

  const forward = Command.make("forward", {
    name: optionalOperand("device", "A paired device's name, or --device"),
    port: optionalOperand("port", "The port on localhost on the device, such as 5432"),
    options: {
      device: deviceFlag("The paired device, in place of the DEVICE argument"),
      local: text("local", "l", "port", "The port to listen on here, on 127.0.0.1 only (default: PORT)"),
      noWake: noWakeFlag,
      keep: toggle("keep", "B", "Hand the forward to this device's daemon, which keeps it, also across its restarts, until --stop; it never wakes DEVICE"),
      list: toggle("list", "Q", "List the forwards this device's daemon keeps, and what each does now"),
      stop: toggle("stop", "X", "End the forward to DEVICE PORT that this device's daemon keeps"),
      json: toggle("json", "j", "With --list: print them as JSON, [{ device, port, local, state, via, why, since, ... }]"),
      state: stateFlag("With --keep, --list and --stop: the local daemon's state file"),
    },
  }, act(async ({ name, port, options: { keep, list, stop, json, state, noWake, ...given } }) => {
    const forwarding = await import("./commands/forward.js");
    if (list) {
      if (name !== undefined || given.device !== undefined || keep || stop || given.local !== undefined) throw new Error("--list takes nothing else: cns forward --list [--json].");
      process.exitCode = await forwarding.listKept({ json, state });
      return;
    }
    if (json) throw new Error("--json goes with --list: cns forward --list --json.");
    const { device, after, options } = paired("forward", "DEVICE PORT", [name, port], given);
    if (after.length !== 1) throw new Error(`forward takes a device and one port: cns forward DEVICE PORT [--local LOCALPORT]${stop ? ", or cns forward --stop DEVICE PORT" : ""}.`);
    if (stop) {
      if (keep || options.local !== undefined) throw new Error(`--stop takes the device and the port alone: cns forward --stop ${device} ${after[0]}.`);
      process.exitCode = await forwarding.stopKept(device, after[0]!, { state });
      return;
    }
    if (keep) {
      process.exitCode = await forwarding.keepForward(device, after[0]!, { local: options.local, state });
      return;
    }
    if (state !== undefined) throw new Error(`--state names this device's daemon for --keep, --list and --stop: cns forward ${device} ${after[0]} --keep --state ${state}.`);
    process.exitCode = await forwarding.forward(device, after[0]!, { ...options, wake: !noWake });
  })).pipe(describe("Reach a port on localhost on a paired device: listen on 127.0.0.1 here and carry each connection there", [
      "Each connection to 127.0.0.1:LOCALPORT here reaches localhost:PORT on DEVICE, 127.0.0.1 or else ::1",
      "there, over the link cns holds to it, directly or through the relay. Any program on this device can",
      "use the port, as with ssh -L. DEVICE must grant this one shell, or the port alone: on DEVICE, run",
      "cns peer grant NAME port:5432 (several: port:5432,port:8080). A lost link closes its connections and",
      "reconnects, and the listener stays. Exit 3 when DEVICE no longer accepts this device, 4 when it no",
      "longer lets it reach the port, 130 after Ctrl-C.",
      "",
      "--keep returns at once and leaves the forward to this device's daemon (cns up), which listens on",
      "127.0.0.1 only and carries each connection over its standing link to DEVICE, with the same grant,",
      "checked for each connection, and the same limits. It keeps the forward across link losses and its",
      "own restarts, in a private file beside its state, until cns forward --stop DEVICE PORT. It never",
      "wakes DEVICE: a device asleep is reached once it wakes. cns forward --list shows each one: listening,",
      "waiting for the link, or error and why, such as a port in use here, which it tries again. A device",
      "removed here, or paired again as another device, stops its forwards. When --keep keeps nothing, it",
      "exits 4 when DEVICE refused this device the port, 3 when DEVICE no longer accepts this device or was",
      "removed here meanwhile, else 1.",
      "Examples: cns forward studio 5432    cns forward studio 3000 --local 13000",
      "          cns forward studio 5432 --keep    cns forward --list    cns forward --stop studio 5432",
    ].join("\n"), "[options] <device> <port>"));

  const proxy = Command.make("proxy", {
    name: optionalOperand("device", "A paired device's name, or --device"),
    options: {
      device: deviceFlag("The paired device, in place of the DEVICE argument"),
      local: text("local", "l", "port", "The port to listen on here, on 127.0.0.1 only (default: 1080)"),
    },
  }, act(async ({ name, options: given }) => {
    const { device, after, options } = paired("proxy", "DEVICE", [name], given);
    once("proxy", "[--local PORT]", after);
    const { proxy } = await import("./commands/proxy.js");
    process.exitCode = await proxy(device, options);
  })).pipe(describe("Reach hosts on a paired device's local networks: a SOCKS5 proxy on 127.0.0.1 here whose connections leave from there", [
      "Each SOCKS5 CONNECT to 127.0.0.1:PORT here leaves from DEVICE, over the link cns holds to it, directly",
      "or through the relay: to hosts on its private local networks (10/8, 172.16/12, 192.168/16, fc00::/7",
      "on a card with a MAC address), never a public address, and to DEVICE itself only on a port cns forward",
      "could reach. DEVICE resolves names, so set the client to send them (socks5h, or Firefox's \"Proxy DNS",
      "when using SOCKS v5\"). DEVICE must grant this one proxy or shell: on DEVICE, run cns peer grant NAME",
      "proxy. Exit 3 when DEVICE no longer accepts this device, 4 when it no longer lets it use its",
      "networks, 130 after Ctrl-C.",
      "Examples: cns proxy studio    cns proxy studio --local 1081    curl -x socks5h://127.0.0.1:1080 http://nas.local:5000/",
    ].join("\n")));

  const mount = Command.make("mount", {
    folders: operands("folder", "The folder, written DEVICE:PATH; or several devices, each DEVICE or DEVICE:PATH, separated by spaces (names alone also by commas), for a folder for each"),
    options: {
      local: text("local", "l", "port", "The port to listen on here, on 127.0.0.1 only (default: 4918)"),
      all: toggle("all", "a", "A folder for each paired device that lets this one use its files, its home unless named DEVICE:PATH"),
    },
  }, act(async ({ folders, options }) => {
    const { mount } = await import("./commands/mount.js");
    process.exitCode = await mount(folders, options);
  })).pipe(describe("Use a folder on a paired device, or on each, as a drive here: a WebDAV server on 127.0.0.1, behind a password, for Finder, Explorer and Linux file managers", [
      "Serves the folder until Ctrl-C, on 127.0.0.1 only. stdout gets the drive's URL, a password made for",
      "this mount (any user name goes with it) and how to mount it: Finder > Go > Connect to Server, net use",
      "on Windows (net start webclient first, as administrator, if it says the folder is not valid), dav://",
      "in GNOME Files and webdav:// in Dolphin. A relative or ~/ PATH starts at the remote user's home.",
      "Each read, save, new folder and rename is a files call checked on DEVICE, over the link cns holds to",
      "it: DEVICE must grant this one files. A save goes to a hidden .NAME.cns-part, then replaces NAME whole;",
      "of two saves to one file the last wins. A rename or move takes a file or an empty folder; a folder that",
      "holds anything, and every delete, are refused with the cns run line that does it, quoted to paste here.",
      "Links on DEVICE are neither shown nor followed. Finder's ._ and .DS_Store files, from Finder, stay in this",
      "command's memory. A lost link is reached again. Exit 1 when the first attempt fails, 3 when DEVICE no",
      "longer accepts this device, 4 when it no longer lets it use its files, 130 after Ctrl-C: eject the drive",
      "first.",
      "",
      "--all, or several devices (studio nas, studio,nas or studio:~/projects nas), serve one drive with a folder",
      "for each device, named as it is here: its home, or the PATH named. Each is the drive above, over that",
      "device's own link and files grant. A device that cannot be reached or refuses is left out, said once on",
      "stderr with what to run, and asked again; with --all, a device paired or granting files later joins and",
      "one unpaired leaves. Nothing is saved at the top level, and no device's folder is renamed or deleted. A",
      "move between two devices is refused (502); a copy is made. Exit 130 after Ctrl-C.",
      "Examples: cns mount studio:~/projects    cns mount studio:/srv/www --local 14918",
      "          cns mount --all    cns mount studio:~/projects nas",
    ].join("\n"), "[options] <device:path> | <device[:path]>... | --all"));

  const identity = Command.make("identity", { json: toggle("json", "j", "Print { publicKey, fingerprint, createdAt, path } as JSON") }, act(async (options) => {
    const { ensureIdentity, identityPath } = await import("./identity.js");
    const { identity, created } = ensureIdentity();
    if (options.json) {
      console.log(JSON.stringify({ publicKey: identity.publicKey, fingerprint: identity.fingerprint, createdAt: identity.createdAt, path: identityPath() }, null, 2));
      return;
    }
    if (created) console.error(`Created this device's identity at ${identityPath()}. Keep the file private; losing it means pairing again.`);
    console.log(`Fingerprint: ${identity.fingerprint}\nPublic key:  ${identity.publicKey}`);
  })).pipe(describe("Show this device's identity for pairing, creating it on first use"));

  const ui = Command.make("ui", {
    target: optionalOperand("target", "DEVICE to open the switcher on, or DEVICE/SESSION to open that session at once"),
    options: {
      device: deviceFlag("The device to open the switcher on, in place of the TARGET argument"),
      session: text("session", "s", "name", "With a device, the session to open at once, in place of DEVICE/SESSION"),
      key: text("key", "k", "key", "The key that opens the switcher, such as C-b (default: CNS_KEY, else C-])"),
    },
  }, act(async ({ target, options }) => {
    const { ui } = await import("./commands/ui.js");
    process.exitCode = await ui({ target: uiTarget(target, options), key: options.key });
  })).pipe(describe("Move between named sessions on every paired device, one at a time or side by side in panes", [
      "A session fills the terminal. Ctrl-] opens the switcher: every paired device and its sessions,",
      "with the selected session's screen beside them. In the switcher:",
      "  Enter   open the selected session         1-9   open that numbered session",
      "  Tab     the session before the last one   Esc   back to the session you came from",
      "  n       start the next shell-N on the selected device",
      "  +       add the selected session in a pane, up to four side by side",
      "  -       close the current session's pane; the session keeps running",
      "  x       kill the selected session (asks first)",
      "  d, q    detach: leave cns ui",
      "Detaching, or closing the terminal, leaves every session running; cns ui returns to them.",
      "A device removes a session an hour after its program ends. Each device's grants apply as",
      "with cns sessions, cns shell --attach and cns kill.",
      "Examples: cns ui    cns ui studio    cns ui studio/build    cns ui -D studio -s build    cns ui --key C-b",
    ].join("\n")));

  const attach = Command.make("attach", { state: stateFlag() }, act(async (options) => {
    const { attachDaemon } = await import("./commands/daemon.js");
    await attachDaemon(options.state);
  })).pipe(describe("Attach an interactive console to a local daemon"));

  const completion = Command.make("completion", { shell: choiceOperand("shell", ["bash", "zsh", "fish", "pwsh"], "bash, zsh, fish or pwsh") }, act(async ({ shell }) => {
    const { completionScript } = await import("./completion.js");
    process.stdout.write(completionScript(shell));
  })).pipe(describe("Print the script that tab-completes cns commands, options, paired devices, named sessions and DEVICE:PATH in a shell", [
      "Load it in each shell once:",
      "  bash  in ~/.bashrc (~/.bash_profile on macOS):  eval \"$(cns completion bash)\"",
      "  zsh   in ~/.zshrc, after compinit:              source <(cns completion zsh)",
      "  fish  cns completion fish > ~/.config/fish/completions/cns.fish",
      "  pwsh  in $PROFILE:                              cns completion pwsh | Out-String | Invoke-Expression",
      "Tab then completes commands and options, paired devices, a device's named sessions, and the",
      "remote path of cns cp DEVICE:PATH, one directory at a time. Sessions and paths come through the",
      "local daemon's link to the device (cns up), with the sessions or files grant the device gives",
      "this one. A device that does not answer within 300 ms offers nothing; nothing else is dialed.",
    ].join("\n")));

  return Command.make("cns").pipe(
    describe("Shells, terminals and files on your paired devices, on Linux, macOS and Windows"),
    Command.withGlobalFlags([
      versionFlag("Print this cns's version; cns status shows the daemon's"),
      tokenFileSetting,
      actionFlag("usage-spec", "U", "Print cns's commands and options as a usage spec (usage.jdx.dev), which usage's tools read", usageSpec),
    ]),
    Command.withSubcommands([
      ...peer, find, daemon, mcp, peers, mesh, secret, skills, gateway,
      start("up", "Run this device as a paired peer: start its daemon, or report the running one (also cns daemon start)"),
      pair, serve, devices, audit, queue, status, doctor, upgrade, wake, forward, proxy, mount, identity, ui, attach,
      taskCommand(act),
      agentCommand(act),
      stop("stop", `Stop the local daemon and its peer connections${keeps} (also cns daemon stop)`),
      completion, helpCommand(["cns"]),
    ]),
  );
}

/** The cns command line as a usage spec, in KDL: what `usage generate` makes docs, completions and SDKs from. */
export const usageSpec = (root: AnyCommand = createCli(), version: string = CNS_VERSION): Promise<string> => specOf(root, version);

/**
 * Run cns with `argv`, the words after cns. Rejects with a UsageError (cli-kit.ts) once a wrong
 * command line's error and help are printed, or with what the command threw.
 */
export async function runCli(argv: readonly string[], output?: Output): Promise<void> {
  const root = createCli();
  // What the completion scripts run on each Tab: the shell, then the words after cns, the last one
  // being typed. They are never read as this command line's own options.
  if (argv[0] === "__complete") {
    const { completeCommand } = await import("./completion.js");
    process.exitCode = await completeCommand(root, argv.slice(1));
    return;
  }
  await run(root, argv, { version: CNS_VERSION, output, missingValue });
}

/** What cns ui opens: TARGET, or --device with or without --session, as DEVICE or DEVICE/SESSION. */
export function uiTarget(argument: string | undefined, { device, session }: { device?: string; session?: string }): string | undefined {
  if (argument !== undefined && device !== undefined) throw new Error("Name the device once: cns ui DEVICE, or cns ui --device DEVICE.");
  if (session === undefined) return argument ?? device;
  const base = argument ?? device;
  if (base === undefined) throw new Error("--session needs its device: cns ui --device DEVICE --session NAME, or cns ui DEVICE/NAME.");
  if (base.includes("/")) throw new Error("Name the session once: cns ui DEVICE/NAME, or cns ui DEVICE --session NAME.");
  return `${base}/${session}`;
}
