import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Terminal from "effect/Terminal";
import * as Argument from "effect/cli/Argument";
import * as CliConfig from "effect/cli/CliConfig";
import * as CliError from "effect/cli/CliError";
import * as CliOutput from "effect/cli/CliOutput";
import * as Command from "effect/cli/Command";
import * as CommandSpec from "effect/cli/CommandSpec";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { paint, plain, type Paint } from "./color.js";

/**
 * What cns builds its command line from. The commands are Effect's (effect/cli), so that
 * usage-spec-effect can export them as a usage spec (`cns --usage-spec`), and this file is all
 * that stands between them and the rest of cns:
 *
 * - how an option or an operand is declared (text, toggle, choice, list; operand, operands,
 *   commandLine);
 * - how a command's action runs: a plain function that may throw, as the commands always were;
 * - what help and errors look like, which stays what cns printed before: a device with an older
 *   cns is recognised by its "error: unknown command" (commands/wake.ts, remove-everywhere.ts),
 *   and the next cns will recognise this one the same way;
 * - what tab completion and the tests read about a command (spec, flagsOf);
 * - the usage spec itself (usageSpec), with what the exporter leaves out.
 */

export type AnyCommand = Command.Command.Any;
export type Spec = CommandSpec.Spec;
export type FlagSpec = CommandSpec.Flag;
export type ArgumentSpec = CommandSpec.Argument;

const absent = <A>(flag: Flag.Flag<Option.Option<A>>): Flag.Flag<A | undefined> => Flag.map(flag, Option.getOrUndefined);
const labelled = <A>(flag: Flag.Flag<A>, short: string | undefined, description: string): Flag.Flag<A> =>
  Flag.withDescription(short === undefined ? flag : Flag.withAlias(flag, short), description);

/** An option that takes a value, `-S, --state <path>`: undefined when it is not given. */
export const text = (name: string, short: string | undefined, metavar: string, description: string): Flag.Flag<string | undefined> =>
  absent(Flag.optional(labelled(Flag.withMetavar(Flag.String(name), metavar), short, description)));

/**
 * An option that is given or not, `-j, --json`: true, or undefined when it is not given. It never
 * takes the next word as its value, which Effect's booleans otherwise do with on, yes, 1 and the
 * like: `cns keys studio build -l 1` types 1. Nor does it have a --no- form of its own.
 */
export const toggle = (name: string, short: string | undefined, description: string): Flag.Flag<boolean | undefined> =>
  absent(Flag.optional(labelled(Flag.withOptionalValue(Flag.withoutNegation(Flag.Boolean(name)), "true"), short, description)));

/** An option that takes one of `choices`. */
export const choice = <const Choices extends ReadonlyArray<string>>(name: string, short: string | undefined, metavar: string, choices: Choices, description: string): Flag.Flag<Choices[number] | undefined> =>
  absent(Flag.optional(labelled(Flag.withMetavar(Flag.Literals(name, choices), metavar), short, description)));

/** An option given any number of times, each use adding a value: undefined when it is not given. */
export const list = (name: string, short: string | undefined, metavar: string, description: string): Flag.Flag<string[] | undefined> =>
  Flag.map(Flag.atLeast(labelled(Flag.withMetavar(Flag.String(name), metavar), short, description), 0), (values) => values.length ? [...values] : undefined);

/** An option for cns itself, which help, completion and the usage spec's readers do not show. */
export const hidden = Flag.withHidden;

const described = <A>(argument: Argument.Argument<A>, description: string | undefined): Argument.Argument<A> =>
  description === undefined ? argument : Argument.withDescription(argument, description);

/** A required operand, `<name>`. */
export const operand = (name: string, description?: string): Argument.Argument<string> => described(Argument.String(name), description);
/** An operand that may be left out, `[name]`: undefined then. */
export const optionalOperand = (name: string, description?: string): Argument.Argument<string | undefined> =>
  Argument.map(Argument.optional(described(Argument.String(name), description)), Option.getOrUndefined);
/** Every operand from here on, `[name...]`, or `<name...>` with `min` 1. It is a command's last operand. */
export const operands = (name: string, description?: string, min = 0): Argument.Argument<string[]> =>
  Argument.map(Argument.variadic(described(Argument.String(name), description), { min }), (values) => [...values]);
/** Marks the operands a command line gives after `--`. */
const AfterDelimiter = Context.Reference<boolean>("cns/cli/AfterDelimiter", { defaultValue: () => false });
/**
 * A command's last operands, which its command line gives after `--`: another program's command
 * line, whose own options cns must not read. The usage spec says so (double_dash), and a client
 * generated from it writes the `--`.
 */
export const commandLine = (name: string, description?: string): Argument.Argument<string[]> =>
  Argument.map(Argument.variadic(Argument.annotate(described(Argument.String(name), description), AfterDelimiter, true), { min: 0 }), (values) => [...values]);
/** A required operand that is one of `choices`. */
export const choiceOperand = <const Choices extends ReadonlyArray<string>>(name: string, choices: Choices, description?: string): Argument.Argument<Choices[number]> =>
  described(Argument.Literals(name, choices), description);

/** What follows the command's path on its usage line, where it is not `[options]` and its operands as declared. */
const Usage = Context.Reference<string | undefined>("cns/cli/Usage", { defaultValue: () => undefined });

/**
 * A command's one-line summary, the text its help ends with, and its usage line where the
 * operands do not say it. The usage spec gets the summary as `help` and both as `long_help`.
 */
export const describe = (summary: string, details?: string, usage?: string) =>
  <Name extends string, Input, E, R, ContextInput>(self: Command.Command<Name, Input, ContextInput, E, R>): Command.Command<Name, Input, ContextInput, E, R> => {
    const described = Command.withDescription(Command.withShortDescription(self, summary), details ? `${summary}\n\n${details}` : summary);
    return usage === undefined ? described : Command.annotate(described, Usage, usage);
  };

/** Where a command's output for the person goes: help and version to `out`, errors to `err`. */
export interface Output {
  out(text: string): void;
  err(text: string): void;
  /** The width help is wrapped to. */
  columns?: number;
}

const terminal: Output = {
  out: (text) => { process.stdout.write(text); },
  err: (text) => { process.stderr.write(text); },
};
/** Parse and run, and print nothing: for tests, and for callers that report the error they catch. */
export const silent: Output = { out: () => {}, err: () => {} };

/** What an action learns about the command line beyond its own options and operands. */
export interface Invocation {
  /** The words after cns, as typed. */
  readonly argv: readonly string[];
  /**
   * The words after the first `--`, which are never read as options, or undefined without one.
   * Effect hands them to the command as its last operands, without saying where they began.
   */
  readonly rest: readonly string[] | undefined;
  /** Print the help of the command at `path`, which starts with cns: on stdout, as `--help` does. */
  help(path: readonly string[]): void;
  /** What an option of the root command (setting) was given, before or after the command's name. */
  global<A>(setting: GlobalFlag.Setting<string, A>): A | undefined;
}

interface Running { invocation: Invocation; root: AnyCommand | undefined; output: Output; version: string }
const Running = Context.Reference<Running>("cns/cli/Running", {
  defaultValue: () => ({ invocation: { argv: [], rest: undefined, help: () => {}, global: () => undefined }, root: undefined, output: silent, version: "" }),
});

/** Thrown by an action to print its command's help on stderr and fail, as a command given nothing to do. */
export class HelpWanted extends Error {
  constructor(readonly path: readonly string[]) { super(`${path.join(" ")}: nothing to do.`); }
}

/** A command line cns could not read. The error, and the help after it, are already printed. */
export class UsageError extends Error {
  readonly exitCode = 1;
  constructor(message: string) { super(message); this.name = "UsageError"; }
}

const failure = (error: unknown) => error instanceof HelpWanted ? new CliError.ShowHelp({ commandPath: [...error.path], errors: [] }) : error;

/**
 * A command's action: a function of its options and operands, which may be async and may throw.
 * What it throws reaches the caller of run as it is. `before` runs first, for every command alike.
 */
export const handler = <A>(run: (input: A, invocation: Invocation) => unknown, before?: (input: A, invocation: Invocation) => unknown) =>
  (input: A): Effect.Effect<void, unknown> => Effect.gen(function* () {
    const running = yield* Running;
    const context = yield* Effect.context<never>();
    const invocation: Invocation = { ...running.invocation, global: (setting) => Context.getOrUndefined(context, setting) };
    for (const step of before ? [before, run] : [run]) {
      const result = yield* Effect.try({ try: () => step(input, invocation), catch: failure });
      if (result instanceof Promise) yield* Effect.tryPromise({ try: () => result, catch: failure });
    }
  });

/** An option of the root command that every command may read: given before or after the command's name. */
export const setting = <A>(name: string, flag: Flag.Flag<A>) => GlobalFlag.Setting(name)({ flag });

/** `-V, --version`: this cns's version, and nothing else. */
export const versionFlag = (description: string) => GlobalFlag.Action({
  flag: Flag.withDefault(labelled(Flag.Boolean("version"), "V", description), false),
  run: () => Effect.gen(function* () { const { output, version } = yield* Running; output.out(`${version}\n`); }),
});

/** An option of the root command that prints something and ends, such as `--usage-spec`. */
export const actionFlag = (name: string, short: string, description: string, print: (root: AnyCommand, version: string) => string | Promise<string>) => GlobalFlag.Action({
  flag: Flag.withDefault(labelled(Flag.Boolean(name), short, description), false),
  run: () => Effect.gen(function* () {
    const { output, root, version } = yield* Running;
    output.out(yield* Effect.promise(async () => print(root!, version)));
  }),
});

/** `help [command...]`, as each command with subcommands has it: the help of the command named, or of `parent`. */
export const helpCommand = (parent: readonly string[]) => Command.make("help", { command: operands("command") },
  handler(({ command }, invocation) => invocation.help([...parent, ...command]))).pipe(describe("display help for command"), Command.unlisted);

/**
 * Whether cns's own help and tab completion show a subcommand. `help` is unlisted only so that
 * the usage spec hides it: a client generated from the spec has no use for it.
 */
export const listed = (sub: { name: string; unlisted: boolean }) => !sub.unlisted || sub.name === "help";

const builtIns = [GlobalFlag.Help] as const;

/** What `root` takes at `path`, which starts with the root's name; a subcommand may be named by its alias. */
export function spec(root: AnyCommand, path: readonly string[]): Spec | undefined {
  const names: string[] = [root.name];
  let found = Option.getOrUndefined(CommandSpec.resolve(root, names, { builtIns }));
  for (const word of path.slice(1)) {
    const sub = found?.subcommands.find((candidate) => candidate.name === word || candidate.alias === word);
    if (!sub) return undefined;
    names.push(sub.name);
    found = Option.getOrUndefined(CommandSpec.resolve(root, names, { builtIns }));
  }
  return path[0] === root.name ? found : undefined;
}

/** Every command of `root`, itself included, hidden ones too. */
export function specs(root: AnyCommand, path: readonly string[] = [root.name]): Spec[] {
  const here = spec(root, path);
  return here ? [here, ...here.subcommands.flatMap((sub) => specs(root, [...path, sub.name]))] : [];
}

/** `--name`, and `-x` when the option has a one-letter form. */
export const long = (flag: FlagSpec) => `--${flag.name}`;
export const short = (flag: FlagSpec) => { const alias = flag.aliases.find((each) => each.length === 1); return alias === undefined ? undefined : `-${alias}`; };
/** Whether the option takes a value as its next word. */
export const takesValue = (flag: FlagSpec) => flag.type._tag !== "Boolean";
/** The values an option or operand takes, when they are listed. */
export const choices = (param: FlagSpec | ArgumentSpec): readonly string[] | undefined => param.type._tag === "Choice" ? param.type.values : undefined;

/**
 * A command's own options, as its help lists them: those declared on it, the ones the root
 * declares for every command when this is the root, and --help; without the hidden ones unless
 * `all`. An option the root declares is read after any command's name too.
 */
export function flagsOf(command: Spec, all = false): FlagSpec[] {
  const own = (flag: FlagSpec) => flag.scope._tag === "Local" || (flag.scope._tag === "Global" && flag.scope.declaredBy?.length === command.path.length);
  const help = command.flags.filter((flag) => flag.scope._tag === "Global" && flag.scope.declaredBy === undefined);
  return [...command.flags.filter(own), ...help].filter((flag) => all || !flag.hidden);
}

const flagTerm = (flag: FlagSpec) => `${[short(flag), long(flag)].filter(Boolean).join(", ")}${takesValue(flag) ? ` <${flag.metavar ?? flag.typeName}>` : ""}`;
const argumentTerm = (argument: ArgumentSpec) => {
  const name = `${argument.metavar ?? argument.name}${argument.variadic ? "..." : ""}`;
  return argument.required ? `<${name}>` : `[${name}]`;
};
const allowed = (values: readonly string[]) => `(choices: ${values.map((value) => JSON.stringify(value)).join(", ")})`;

/** `text` in lines of at most `width` characters, broken at spaces; lines it already has are kept. */
function wrap(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => {
    const lines: string[] = [];
    let current = "";
    for (const word of line.split(" ")) {
      if (current && current.length + 1 + word.length > width) { lines.push(current); current = word; }
      else current = current ? `${current} ${word}` : word;
    }
    return [...lines, current];
  });
}

/** A help section: each term with its description beside it, in a column `widest` wide, wrapped where there is room to. */
function section(title: string, items: ReadonlyArray<readonly [string, string]>, widest: number, width: number, p: Paint): string[] {
  if (!items.length) return [];
  const room = width - widest - 4;
  return [p.bold(`${title}:`), ...items.flatMap(([term, description]) => {
    if (!description) return [`  ${p.cyan(term)}`];
    const [first, ...more] = room < 40 ? [description] : wrap(description, room);
    return [`  ${p.cyan(term)}${" ".repeat(widest - term.length)}  ${first}`, ...more.map((line) => `${" ".repeat(widest + 4)}${line}`)];
  }), ""];
}

const usageLine = (command: Spec, p: Paint) => {
  const usage = Context.get(command.annotations, Usage)
    ?? ["[options]", ...command.subcommands.length ? ["[command]"] : [], ...command.arguments.map(argumentTerm)].join(" ");
  return `${p.bold("Usage:")} ${[...command.path, usage].join(" ")}`;
};

/** The help of the command at `path`, as `--help` prints it; `p` colors it for a terminal. */
export function helpText(root: AnyCommand, path: readonly string[], width = 80, p: Paint = plain): string {
  const command = spec(root, path);
  if (!command) throw new Error(`error: unknown command '${path.slice(1).join(" ")}'`);
  const summary = command.shortDescription ?? command.description ?? "";
  const details = (command.description ?? "").slice(summary.length).replace(/^\n+/, "");
  const noted = (param: FlagSpec | ArgumentSpec) => [param.description, choices(param) && allowed(choices(param)!)].filter(Boolean).join(" ");
  const operands = command.arguments.some((argument) => argument.description)
    ? command.arguments.map((argument) => [argument.metavar ?? argument.name, noted(argument)] as const) : [];
  const options = flagsOf(command).map((flag) => [flagTerm(flag), flag.scope._tag === "Global" && flag.scope.declaredBy === undefined ? "display help for command" : noted(flag)] as const);
  const subcommands = command.subcommands.filter(listed).map((sub) => {
    const child = spec(root, [...command.path, sub.name])!;
    // Its own options, hidden ones too, beside --help.
    const takesOptions = flagsOf(child, true).length > 1 ? " [options]" : "";
    return [`${sub.name}${takesOptions}${child.arguments.map((argument) => ` ${argumentTerm(argument)}`).join("")}`, sub.shortDescription ?? sub.description ?? ""] as const;
  });
  // One column for every section's terms.
  const widest = Math.max(0, ...[...operands, ...options, ...subcommands].map(([term]) => term.length));
  return [
    usageLine(command, p), "",
    ...summary ? [...wrap(summary, width), ""] : [],
    ...section("Arguments", operands, widest, width, p),
    ...section("Options", options, widest, width, p),
    ...section("Commands", subcommands, widest, width, p),
    ...details ? [details] : [],
  ].join("\n").replace(/\n+$/, "") + "\n";
}

/** A value an option was given without: what to say in place of "argument missing", by the option's name. */
export type MissingValue = (option: string) => string | undefined;

/** One problem with the command line, in the words cns has always used for it. */
function problem(error: CliError.CliError, command: Spec | undefined, missing: MissingValue): string {
  const hint = (suggestions: readonly string[]) => suggestions.length ? `\n(Did you mean ${suggestions[0]}?)` : "";
  const term = (option: string) => { const flag = command?.flags.find((candidate) => candidate.name === option); return flag ? flagTerm(flag) : `--${option}`; };
  switch (error._tag) {
    case "UnrecognizedOption": return `error: unknown option '${error.option}'${hint(error.suggestions)}`;
    case "UnknownSubcommand": return `error: unknown command '${error.subcommand}'${hint(error.suggestions)}`;
    case "MissingArgument": return `error: missing required argument '${error.argument}'`;
    case "MissingOption": return `error: required option '--${error.option}' not specified`;
    case "UnexpectedArgument": {
      const expected = command?.arguments.length ?? 0;
      return `error: too many arguments for '${command?.name ?? "cns"}'. Expected ${expected} argument${expected === 1 ? "" : "s"} but got ${expected + error.arguments.length}.`;
    }
    case "InvalidValue": {
      if (error.kind === "argument") {
        const allowed = command?.arguments.find((argument) => argument.name === error.option);
        if (error.value === "" || /^Expected at least/.test(error.expected)) return `error: missing required argument '${error.option}'`;
        return `error: command-argument value '${error.value}' is invalid for argument '${error.option}'.${allowed && choices(allowed) ? ` Allowed choices are ${choices(allowed)!.join(", ")}.` : ` Expected ${error.expected.replace(/^Expected /, "")}.`}`;
      }
      if (/ occurrences$/.test(error.value)) return `error: option '--${error.option}' is given more than once`;
      if (error.value === "") return missing(error.option) ?? `error: option '${term(error.option)}' argument missing`;
      const allowed = command?.flags.find((flag) => flag.name === error.option);
      return `error: option '${term(error.option)}' argument '${error.value}' is invalid.${allowed && choices(allowed) ? ` Allowed choices are ${choices(allowed)!.join(", ")}.` : ` Expected ${error.expected.replace(/^Expected /, "")}.`}`;
    }
    default: return `error: ${error.message}`;
  }
}

export interface RunOptions {
  version: string;
  /** Where help and errors are printed: this process's stdout and stderr unless given. */
  output?: Output;
  missingValue?: MissingValue;
}

/** The services Effect's CLI asks for and cns never uses: it reads no files and asks no questions through them. */
const unused = Layer.mergeAll(
  FileSystem.layerNoop({}), Path.layer, Stdio.layerTest({}),
  Layer.succeed(Terminal.Terminal, Terminal.make({
    columns: Effect.succeed(80), rows: Effect.succeed(24), size: Effect.die("cns asks Effect for no terminal"),
    readInput: Effect.die("cns reads no input through Effect"), readLine: Effect.die("cns reads no input through Effect"), display: () => Effect.void,
  })),
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => Effect.die("cns starts no program through Effect"))),
  CliConfig.layer({ builtIns }),
);

/**
 * `argv` with each option's value that starts with a dash joined to its option, `--until=-x` for
 * `--until -x`. An option that takes a value takes the next word as it, whatever the word is,
 * while Effect reads a word that starts with a dash as an option. Only `--` is never a value:
 * what follows it is not read as options at all.
 */
function attachValues(root: AnyCommand, argv: readonly string[]): string[] {
  const out: string[] = [];
  let command = spec(root, [root.name])!;
  let operands = 0;
  for (let at = 0; at < argv.length; at++) {
    const word = argv[at]!;
    if (word === "--") { out.push(...argv.slice(at)); break; }
    const next = argv[at + 1];
    if (/^-./.test(word)) {
      // Every option the command reads: its own, and those the root declares for all commands.
      const option = command.flags.find((flag) => long(flag) === word || short(flag) === word);
      if (option && takesValue(option) && next !== undefined && next !== "--") {
        out.push(...next.startsWith("-") ? [`${word}=${next}`] : [word, next]);
        at++;
      } else out.push(word);
      continue;
    }
    // Only a command's first operand may name a subcommand.
    const sub = operands ? undefined : spec(root, [...command.path, word]);
    if (sub) command = sub;
    else operands++;
    out.push(word);
  }
  return out;
}

/** A KDL string, quoted as usage-spec-effect quotes one. */
const kdl = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

/**
 * `root` as a usage spec in KDL (https://usage.jdx.dev/spec), from which usage's tools make
 * documentation, completions and SDKs. usage-spec-effect writes it from the commands; added here
 * is what it does not say and a generated client needs:
 * - the options the root declares for every command, as `global` flags;
 * - `double_dash="required"` on the operands that follow `--` (commandLine).
 */
export async function usageSpec(root: AnyCommand, version?: string): Promise<string> {
  const { generate } = await import("usage-spec-effect");
  const lines = generate(root as Parameters<typeof generate>[0], version === undefined ? {} : { version }).split("\n");
  const settings = spec(root, [root.name])!.flags.filter((flag) => flag.scope._tag === "Global" && flag.scope.kind === "Setting" && flag.scope.declaredBy !== undefined);
  const globals = settings.flatMap((flag) => {
    const head = `flag ${kdl([short(flag), long(flag)].filter(Boolean).join(" "))}${flag.description ? ` help=${kdl(flag.description)}` : ""} global=#true`;
    return takesValue(flag) ? [`${head} {`, `    arg ${kdl(`<${flag.metavar ?? flag.typeName}>`)}`, "}"] : [head];
  });
  // The root's flags come before its commands.
  const first = lines.findIndex((line) => line.startsWith("cmd "));
  lines.splice(first < 0 ? lines.length : first, 0, ...globals);
  // The exporter indents by four spaces for each command a line is inside, and writes a command's
  // operands before its subcommands: an operand's line belongs to the command last opened at its depth.
  const path = [root.name];
  return lines.map((line) => {
    const opened = /^( *)cmd "([^"]+)"/.exec(line);
    if (opened) { path.length = 1 + opened[1]!.length / 4; path.push(opened[2]!); return line; }
    const operand = /^( *)arg "[<[]([^>\]]+)[>\]]…?"/.exec(line);
    if (!operand || 1 + operand[1]!.length / 4 !== path.length) return line;
    const declared = spec(root, path)?.arguments.find((argument) => argument.name === operand[2]);
    return declared && Context.get(declared.annotations, AfterDelimiter) ? `${line} double_dash="required"` : line;
  }).join("\n");
}

function program(root: AnyCommand, argv: readonly string[], options: RunOptions): { effect: Effect.Effect<void, unknown>; problems: string[] } {
  const output = options.output ?? terminal;
  // A terminal may say it is 0 columns wide, as one under script(1) does.
  const width = (stream: "stdout" | "stderr") => output.columns ?? ((output === terminal ? process[stream].columns : undefined) || 80);
  // Color only for this process's own terminal: never for an Output a caller passes, as tests do.
  const colors = (stream: "stdout" | "stderr") => output === terminal ? paint(process[stream]) : plain;
  const help = (path: readonly string[], stream: "stdout" | "stderr") => helpText(root, path, width(stream), colors(stream));
  const problems: string[] = [];
  const delimiter = argv.indexOf("--");
  const invocation: Invocation = {
    argv, rest: delimiter < 0 ? undefined : argv.slice(delimiter + 1),
    help: (path) => output.out(help(path, "stdout")),
    global: () => undefined,
  };
  const presenter = CliOutput.layerPresenter({
    present: (event) => Effect.sync(() => {
      if (event._tag === "Version") output.out(`${event.version}\n`);
      else if (event._tag === "Help" && event.reason === "Requested") output.out(help(event.commandPath, "stdout"));
      else {
        // A command line that is wrong, or names no command: the errors, then the help, on stderr.
        const command = spec(root, event.commandPath);
        const lines = event._tag === "InvalidInvocation" ? event.errors.map((error) => problem(error, command, options.missingValue ?? (() => undefined))) : [];
        problems.push(...lines);
        const { red } = colors("stderr");
        output.err(`${lines.map((line) => `${line.replace(/^error:/, red("error:"))}\n`).join("")}${lines.length ? "\n" : ""}${help(event.commandPath, "stderr")}`);
      }
    }),
  });
  const effect = Command.runWith(root as Command.Command<string, unknown, unknown, unknown, never>, { version: options.version })(attachValues(root, argv)).pipe(
    Effect.provideService(Running, { invocation, root, output, version: options.version }),
    Effect.provide(Layer.merge(unused, presenter)),
  );
  return { effect, problems };
}

function settle(exit: Exit.Exit<void, unknown>, problems: string[]): void {
  if (Exit.isSuccess(exit)) return;
  const failed = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failed)) throw Cause.squash(exit.cause);
  if (CliError.isCliError(failed.value)) throw new UsageError(problems.join("\n") || "A command is required.");
  throw failed.value;
}

/**
 * Read `argv`, the words after cns, as `root`'s command line and run the command it names.
 * Rejects with UsageError once the error and the help are printed, or with what the action threw.
 */
export async function run(root: AnyCommand, argv: readonly string[], options: RunOptions): Promise<void> {
  const { effect, problems } = program(root, argv, options);
  settle(await Effect.runPromiseExit(effect), problems);
}

/** As run, for actions that are not async: it returns once the action has. */
export function runSync(root: AnyCommand, argv: readonly string[], options: RunOptions): void {
  const { effect, problems } = program(root, argv, options);
  settle(Effect.runSyncExit(effect), problems);
}

export { Command };
