import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/**
 * cns's own reader of env files, for `--env-file` and `cns secret import`. An env file may be
 * committed and shared, so reading one must never run or expand anything: `$(...)`, backticks
 * and `${...}` are plain text here. The parser of @dotenvx/primitives runs `$(...)` while it
 * parses, so cns does not use it (dotenvx-primitives.d.ts).
 *
 * What it reads: `NAME=VALUE` lines, blank lines and lines that start with `#`, each line
 * optionally starting with `export `. A value is bare, in single quotes or in double quotes; a
 * quoted value may span lines. Single quotes keep everything as it is. Double quotes read `\n`
 * as a line break, `\"` as a quote and `\\` as a backslash, and keep any other backslash. A bare
 * value ends at a `#` that starts it or follows a space or tab, and its spaces at either end go.
 * Anything else is an error that names the file and the line, and never what the line holds,
 * as that may be a value.
 */

/** One variable a file sets, and the line it starts on. */
export interface EnvEntry { name: string; value: string; line: number }

/** An env file, or inject's template, holds at most this many bytes: far more than any holds, and little to read. */
export const MAX_ENV_FILE_BYTES = 1024 * 1024;

/**
 * Names as env files write them: letters, digits, `_`, `.` and `-`. What uses the entries checks
 * its own rule: a variable's name for --env-file, a secret's name for import.
 */
const NAME = /^([A-Za-z0-9_.-]+)[ \t]*=[ \t]*/;
const EXPORT = /^export[ \t]+/;
/** After a closing quote: nothing but spaces, tabs and a comment. */
const AFTER_QUOTE = /^[ \t]*(?:#.*)?$/;

/** The variables `text` sets, in order. `file` names it in errors. */
export function parseEnv(text: string, file: string): EnvEntry[] {
  const at = (line: number, what: string) => new Error(`${file}, line ${line}: ${what}`);
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const entries: EnvEntry[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    if (lines[index]!.includes("\0")) throw at(line, "holds a NUL byte, which no variable can hold.");
    let rest = lines[index]!.trimStart();
    if (rest === "" || rest.startsWith("#")) continue;
    rest = rest.replace(EXPORT, "");
    const named = NAME.exec(rest);
    if (!named) throw at(line, "is not NAME=VALUE, a # comment or a blank line.");
    const name = named[1]!;
    rest = rest.slice(named[0].length);
    const quote = rest[0];
    if (quote !== "'" && quote !== "\"") {
      const comment = /(?:^|[ \t])#/.exec(rest);
      entries.push({ name, value: (comment ? rest.slice(0, comment.index) : rest).trimEnd(), line });
      continue;
    }
    // A quoted value: up to its closing quote, on this line or a later one.
    let value = "";
    let text = rest.slice(1);
    for (;;) {
      const closed = quote === "'" ? text.indexOf("'") : closingDoubleQuote(text);
      if (closed >= 0) {
        value += quote === "'" ? text.slice(0, closed) : unescape(text.slice(0, closed));
        if (!AFTER_QUOTE.test(text.slice(closed + 1))) throw at(index + 1, "has text after the closing quote. Put a # before a comment.");
        break;
      }
      value += (quote === "'" ? text : unescape(text)) + "\n";
      index++;
      if (index >= lines.length) throw at(line, "opens a quoted value that is never closed.");
      if (lines[index]!.includes("\0")) throw at(index + 1, "holds a NUL byte, which no variable can hold.");
      text = lines[index]!;
    }
    entries.push({ name, value, line });
  }
  return entries;
}

/** Where the first double quote not escaped by a backslash is in `text`, or -1. */
function closingDoubleQuote(text: string): number {
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "\\") at++;
    else if (text[at] === "\"") return at;
  }
  return -1;
}

/** A double-quoted value's escapes: \n, \" and \\. Any other backslash stays. */
function unescape(text: string): string {
  return text.replace(/\\([n"\\])/g, (_, char: string) => char === "n" ? "\n" : char);
}

/**
 * Open without following a FIFO's wait: a FIFO named as an env file is refused rather than
 * waited on. Windows has no such flag, and no FIFOs where a file is named.
 */
const NO_WAIT = process.platform === "win32" ? 0 : constants.O_NONBLOCK ?? 0;

/** The bytes of `file`, a regular file of at most MAX_ENV_FILE_BYTES; `what` names such a file in errors, as "an env file". */
export function readSmallFile(file: string, what: string): Buffer {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | NO_WAIT); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `${file}: no such file.` : `Cannot read ${file}: ${code ?? (error as Error).message}.`);
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${file} is not a file.`);
    if (stats.size > MAX_ENV_FILE_BYTES) throw new Error(`${file} holds ${stats.size} bytes; ${what} holds at most ${MAX_ENV_FILE_BYTES}.`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** The variables the env file `file` sets, in order. */
export function readEnvFile(file: string): EnvEntry[] {
  const bytes = readSmallFile(file, "an env file");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`${file} is not UTF-8 text.`); }
  return parseEnv(text, file);
}
