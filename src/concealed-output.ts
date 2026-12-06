// Where cns conceals secret values in the output of a command it runs (docs/adr/0027-concealing-secret-values.md):
// the streams, sinks and copies of output around the filter in conceal.ts.
import type { Readable, Writable } from "node:stream";
import { RpcTarget } from "capnweb";
import { Concealer, concealAll, MIN_CONCEALED_BYTES, patternsFor, type Patterns } from "./conceal.js";
import type { ExecSink, RunResult } from "./shell.js";

export { MASK, MIN_CONCEALED_BYTES } from "./conceal.js";

export type Stream = "stdout" | "stderr";

/**
 * The patterns that conceal the values of `variables`, and the names of those too short to conceal;
 * no patterns when none is long enough, so that output with nothing to conceal is not touched.
 */
export function variablePatterns(variables: Readonly<Record<string, string>> | undefined): { patterns?: Patterns; short: string[] } {
  const names = Object.keys(variables ?? {});
  if (!names.length) return { short: [] };
  const { patterns, short } = patternsFor(names.map((name) => variables![name]!));
  return { ...patterns.list.length ? { patterns } : {}, short: short.map((index) => names[index]!) };
}

/**
 * The variables of `env` that `secret` names: those whose values are secrets, which are concealed.
 * The others are literals the person gave, such as LOG_LEVEL=debug, and are shown as printed.
 */
export function secretsOf(env: Readonly<Record<string, string>> | undefined, secret: readonly string[] | undefined): Record<string, string> {
  return Object.fromEntries((secret ?? []).filter((name) => env && Object.hasOwn(env, name)).map((name) => [name, env![name]!]));
}

/** What a command says once on stderr for each value too short to conceal, by its name, never its value. */
export const tooShort = (names: readonly string[]): string =>
  names.map((name) => `cns: ${name} is shorter than ${MIN_CONCEALED_BYTES} bytes, so its value is not concealed in the output.\n`).join("");

/** One filter for each of a command's two output streams. */
export class OutputFilter {
  #streams: Record<Stream, Concealer>;
  constructor(patterns: Patterns) { this.#streams = { stdout: new Concealer(patterns), stderr: new Concealer(patterns) }; }
  /** What may be shown of `data` now. */
  write(stream: Stream, data: Uint8Array): Uint8Array { return this.#streams[stream].write(data); }
  /** What `stream` held back, once it has ended. */
  end(stream: Stream): Uint8Array { return this.#streams[stream].end(); }
}

/** A filter that conceals the values of `secrets`, or undefined when none is long enough to conceal. */
export function filterFor(secrets: Readonly<Record<string, string>> | undefined): OutputFilter | undefined {
  const { patterns } = variablePatterns(secrets);
  return patterns && new OutputFilter(patterns);
}

/**
 * Pass what `source` gives through a filter to `target`, as a pipe would, and resolve once the
 * source has ended and the rest has been written. When `target` closes, as stdout does under
 * `| head`, the source is closed too and `broken` runs, so that the caller can end the command
 * as a write to the closed target would (SIGPIPE): the pipes Bun gives a child do not.
 */
export function pipeConcealed(source: Readable, target: Writable, patterns: Patterns, broken: () => void = () => {}): Promise<void> {
  const concealer = new Concealer(patterns);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const closed = () => {
      if (done) return;
      // The command first, so that it ends before a write of its own could fail.
      broken();
      source.destroy();
      finish();
    };
    // A closed pipe is reported as an error event too, once for each write that was under way: without
    // a listener for each of them it would end this process, so this one stays.
    target.on("error", closed);
    const write = (data: Uint8Array, then?: () => void) => {
      if (done) return;
      if (!data.length) { then?.(); return; }
      try {
        const room = target.write(data, (error) => { if (error) closed(); else then?.(); });
        if (!room) { source.pause(); target.once("drain", () => source.resume()); }
      } catch { closed(); }
    };
    let ending = false;
    const end = () => {
      if (ending) return;
      ending = true;
      write(concealer.end(), finish);
    };
    source.on("data", (data: Buffer) => write(concealer.write(data)));
    source.once("end", end);
    source.once("close", end);
    source.once("error", end);
  });
}

/**
 * `inner` behind a filter for each stream: what a command on another device prints here. `end`
 * lets out what is held back once the command has ended. The sink offers only `output` to the
 * device that calls it.
 */
export function concealedSink(inner: ExecSink, patterns: Patterns): { sink: ExecSink; end(): Promise<void> } {
  const filter = new OutputFilter(patterns);
  class Sink extends RpcTarget implements ExecSink {
    async output(stream: Stream, data: Uint8Array): Promise<void> {
      const shown = filter.write(stream, data);
      if (shown.length) await inner.output(stream, shown);
    }
  }
  return {
    sink: new Sink(),
    async end() {
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = filter.end(stream);
        if (rest.length) await inner.output(stream, rest);
      }
    },
  };
}

/** A command's whole output, as cns mcp gets it, with the values of `patterns` concealed in it. */
export function concealResult<T extends Pick<RunResult, "stdout" | "stderr">>(result: T, patterns: Patterns | undefined): T {
  if (!patterns) return result;
  const conceal = (text: string) => Buffer.from(concealAll(patterns, Buffer.from(text, "utf8"))).toString("utf8");
  return { ...result, stdout: conceal(result.stdout), stderr: conceal(result.stderr) };
}
