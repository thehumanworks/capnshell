import assert from "node:assert/strict";
import test from "node:test";
import { flagsOf, long, short, silent, spec, specs, UsageError } from "./cli-kit.js";
import { createCli, runCli, uiTarget, usageSpec } from "./cli-program.js";

/** Every command a person can type, the root included. */
const commands = () => { const root = createCli(); return specs(root).filter((command) => !command.unlisted); };

test("every option has a short form, and no two options of a command share one", () => {
  for (const command of commands()) {
    const shorts = new Map<string, string>();
    // Hidden options are for cns itself, such as the ones cns daemon runs the daemon with.
    for (const option of flagsOf(command)) {
      const letter = short(option);
      assert.ok(letter, `${command.path.join(" ")} ${long(option)} has no short form`);
      assert.ok(!shorts.has(letter), `${command.path.join(" ")}: ${letter} is both ${shorts.get(letter)} and ${long(option)}`);
      shorts.set(letter, long(option));
    }
  }
});

test("the options that name a device, a session or a state file have the same short form everywhere", () => {
  const same: Record<string, string> = { "--device": "-D", "--session": "-s", "--state": "-S", "--json": "-j", "--secret": "-e", "--cwd": "-w", "--history": "-H", "--key": "-k" };
  for (const command of commands()) {
    for (const option of flagsOf(command)) {
      if (same[long(option)]) assert.equal(short(option), same[long(option)], `${command.path.join(" ")} ${long(option)}`);
    }
  }
});

test("an option is given or not: it has no --no- form of its own and never takes the next word", () => {
  for (const command of commands()) {
    for (const option of flagsOf(command, true).filter((option) => option.type._tag === "Boolean" && option.scope._tag === "Local")) {
      assert.equal(option.negation, undefined, `${command.path.join(" ")} ${long(option)}`);
      assert.equal(option.optionalValue, "true", `${command.path.join(" ")} ${long(option)}`);
    }
  }
});

test("cns ui opens DEVICE or DEVICE/SESSION, named as its argument or with --device and --session", () => {
  assert.equal(uiTarget(undefined, {}), undefined);
  assert.equal(uiTarget("studio", {}), "studio");
  assert.equal(uiTarget("studio/build", {}), "studio/build");
  assert.equal(uiTarget(undefined, { device: "studio" }), "studio");
  assert.equal(uiTarget(undefined, { device: "studio", session: "build" }), "studio/build");
  assert.equal(uiTarget("studio", { session: "build" }), "studio/build");
  assert.throws(() => uiTarget("studio", { device: "studio" }), /Name the device once/);
  assert.throws(() => uiTarget(undefined, { session: "build" }), /--session needs its device/);
  assert.throws(() => uiTarget("studio/build", { session: "build" }), /Name the session once/);
});

test("peer and gateway commands take the device as their argument or with --device, once", async () => {
  const parse = (argv: string[]) => runCli(argv, silent);
  await assert.rejects(parse(["peer", "remove"]), /peer remove requires a paired device's name: cns peer remove NAME, or --device DEVICE/);
  await assert.rejects(parse(["peer", "remove", "-D", "studio", "laptop"]), /peer remove takes one device/);
  await assert.rejects(parse(["peer", "remove", "phone", "--fingerprint", "aaaa-bbbb-cccc-dddd-eeee-ffff"]), /Name the device once: cns peer remove NAME, or cns peer remove --fingerprint FINGERPRINT/);
  // A name is never taken as a fingerprint, nor a fingerprint as a name.
  await assert.rejects(parse(["peer", "remove", "--fingerprint", "phone", "--everywhere"]), /^Error: phone is not a fingerprint: those are six groups of four letters and digits, as cns peers shows them\.$/);
  // The fingerprint is the only text that goes on other devices' command lines, so nothing else gets through.
  for (const given of ["aaaa-bbbb-cccc-dddd-eeee-ffff; rm -rf ~", "aaaa-bbbb-cccc-dddd-eeee-ffff\n", "xaaaa-bbbb-cccc-dddd-eeee-ffff", "aaaa-bbbb-cccc-dddd-eeee-fff", "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF", "aaaa-bbbb-cccc-dddd-eeee-$(id)", "aaaa-bbbb-cccc-dddd-eeee-ffff-gggg"]) {
    await assert.rejects(parse(["peer", "remove", "--fingerprint", given, "--everywhere"]), / is not a fingerprint: /, JSON.stringify(given));
  }
  await assert.rejects(parse(["peer", "address", "-D", "studio"]), /peer address requires at least one address/);
  await assert.rejects(parse(["gateway", "remove", "studio", "-D", "studio"]), /gateway remove takes one device/);
  await assert.rejects(parse(["doctor", "studio", "--device", "studio"]), /Name the device once: cns doctor studio, or cns doctor --device studio/);
});

test("cns find takes its devices as arguments or with --device, once", async () => {
  const parse = (argv: string[]) => runCli(argv, silent);
  await assert.rejects(parse(["find", "report", "studio", "-D", "nas"]), /^Error: Name the devices once: cns find PATTERN studio nas, or cns find PATTERN --device studio,nas\.$/);
  await assert.rejects(parse(["find", "report", "studio,", "nas"]), /^Error: Separate the devices' names with spaces or commas: cns find PATTERN studio nas\.$/);
  // The pattern is checked before any device is reached.
  await assert.rejects(parse(["find", "docs/report", "studio"]), /PATTERN matches a file's name, without a folder/);
});

test("cns doctor --fix fixes this device only, as text, and --dry-run goes with it", async () => {
  const parse = (argv: string[]) => runCli(argv, silent);
  // Another device runs it there, through the shell grant, as any command: no new grant or call.
  await assert.rejects(parse(["doctor", "studio", "--fix"]), /^Error: cns doctor --fix checks and fixes this device only\. For studio, run: cns run studio -- cns doctor --fix$/);
  await assert.rejects(parse(["doctor", "--fix", "--json"]), /leave out --json/);
  await assert.rejects(parse(["doctor", "--dry-run"]), /--dry-run goes with --fix: cns doctor --fix --dry-run/);
});

test("cns --usage-spec prints every command and option as a usage spec", async () => {
  const root = createCli();
  const kdl = await usageSpec(root);
  assert.match(kdl, /^name "cns"\nbin "cns"\nversion "\d+\.\d+\.\d+"\nabout "Shells, terminals and files/);
  for (const sub of spec(root, ["cns"])!.subcommands) assert.ok(kdl.includes(`\ncmd "${sub.name}" help=`), sub.name);
  // Each option a command lists as its own, with both its forms. The root's are read anywhere, which the exporter does not say.
  for (const command of specs(root).filter((command) => command.path.length > 1)) {
    for (const option of flagsOf(command).filter((option) => option.scope._tag === "Local")) {
      assert.ok(kdl.includes(`flag "${short(option)} ${long(option)}" help=`), `${command.path.join(" ")} ${long(option)}`);
    }
  }
  // The options cns keeps for itself are marked, so that docs, completions and SDKs made from the spec leave them out,
  // and so is each command's help subcommand.
  assert.match(kdl, /flag "--bind" help="Numeric interface address" hide=#true/);
  assert.equal(kdl.match(/^ *cmd "help" help="display help for command" hide=#true \{$/gm)?.length, specs(root).filter((command) => command.name === "help").length);
  // What the exporter does not say: the option every command reads, and the operands that follow --.
  assert.match(kdl, /\nflag "-f --token-file" help="[^"]+" global=#true \{\n    arg "<path>"\n\}\ncmd "run" /);
  const afterDelimiter = [...kdl.matchAll(/^( *)arg "\[command\]…" required=#false var=#true double_dash="required"$/gm)].map((match) => match[1]!.length);
  assert.deepEqual(afterDelimiter, [4, 4, 8, 8], "cns run, cns shell, cns secret run and cns task add");
  // And cns agent's prompt.
  assert.match(kdl, /^    arg "\[prompt\]…" required=#false var=#true double_dash="required"$/m);
  assert.equal(kdl.match(/double_dash/g)?.length, 5);
  assert.match(kdl, /flag "-A --auto" help="[^"]+" \{\n\s+arg "<mode>" \{\n\s+choices "on" "off" "status"/);
  let printed = "";
  await runCli(["--usage-spec"], { out: (text) => { printed += text; }, err: () => {} });
  assert.equal(printed, kdl);
});

test("help is printed for --help and for help, and after a command line cns cannot read", async () => {
  const capture = async (argv: string[]) => {
    const seen = { out: "", err: "", error: undefined as unknown };
    await runCli(argv, { out: (text) => { seen.out += text; }, err: (text) => { seen.err += text; } }).catch((error: unknown) => { seen.error = error; });
    return seen;
  };
  const asked = await capture(["peer", "remove", "--help"]);
  assert.match(asked.out, /^Usage: cns peer remove \[options\] <name>\n\nUnpair a device/);
  assert.deepEqual([asked.err, asked.error], ["", undefined]);
  assert.equal((await capture(["help", "peer", "remove"])).out, asked.out);
  assert.equal((await capture(["peer", "help", "remove"])).out, asked.out);
  // The words a device with an older cns is recognised by (commands/wake.ts, remove-everywhere.ts), then the help, on stderr.
  const unknown = await capture(["wakeup"]);
  assert.match(unknown.err, /^error: unknown command 'wakeup'\n\(Did you mean wake\?\)\n\nUsage: cns \[options\] \[command\]\n/);
  assert.ok(unknown.error instanceof UsageError && unknown.error.exitCode === 1 && unknown.out === "");
  assert.match((await capture(["peer", "remove", "--fingerprnt", "x"])).err, /^error: unknown option '--fingerprnt'\n\(Did you mean --fingerprint\?\)\n\nUsage: cns peer remove/);
  assert.match((await capture(["find"])).err, /^error: missing required argument 'pattern'\n\nUsage: cns find/);
  assert.match((await capture(["peer", "list", "extra"])).err, /^error: too many arguments for 'list'\. Expected 0 arguments but got 1\./);
  assert.match((await capture(["upgrade", "--auto", "maybe"])).err, /^error: option '-A, --auto <mode>' argument 'maybe' is invalid\. Allowed choices are on, off, status\./);
  assert.match((await capture(["audit", "--limit"])).err, /^error: option '-l, --limit <n>' argument missing/);
  assert.match((await capture(["audit", "-l", "1", "-l", "2"])).err, /^error: option '--limit' is given more than once/);
  // A command that needs a subcommand, given none: its help on stderr, and a failing status.
  const bare = await capture(["peer"]);
  assert.match(bare.err, /^Usage: cns peer \[options\] \[command\]/);
  assert.ok(bare.error instanceof UsageError && bare.out === "");
});

test("cns mesh join takes a code as one word or as four, and one mesh otherwise", async () => {
  const parse = (argv: string[]) => runCli(argv, silent);
  // Refused as it is read, before the code is used or anything is saved.
  await assert.rejects(parse(["mesh", "join", "--code", "orbit", "canyon"]), /A code is a number and three words/);
  await assert.rejects(parse(["mesh", "join", "home", "work", "--via", "studio"]), /^Error: mesh join takes one mesh: cns mesh join home --via DEVICE\.$/);
});
