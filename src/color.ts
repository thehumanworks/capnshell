/*
 * Color in what cns prints for a person. It is on only where a person reads it, a terminal, so
 * that pipes, files, --json and --usage-spec stay plain text. As in Node, FORCE_COLOR turns it on
 * even in a pipe (FORCE_COLOR=0 or false turns it off), and otherwise NO_COLOR (https://no-color.org)
 * or TERM=dumb turns it off. Windows terminals show it too: Bun turns on their escape sequences,
 * which cns shell and cns ui already rely on.
 */

const STYLES = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] } as const;
export type Style = keyof typeof STYLES;
/** A function for each style that wraps text in it, or returns the text as it is where color is off. */
export type Paint = Record<Style, (text: string) => string>;

type Env = Record<string, string | undefined>;

/** Whether text written to `stream` should be in color. */
export function colorful(stream: { isTTY?: boolean }, env: Env = process.env): boolean {
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  if (env.NO_COLOR) return false;
  return !!stream.isTTY && env.TERM !== "dumb";
}

/** The styles for text written to `stream`: process.stdout, or process.stderr for errors and warnings. */
export function paint(stream: { isTTY?: boolean }, env: Env = process.env): Paint {
  const on = colorful(stream, env);
  return Object.fromEntries(Object.entries(STYLES).map(([name, [open, close]]) =>
    [name, (text: string) => on && text ? `\x1b[${open}m${text}\x1b[${close}m` : text])) as Paint;
}

/** Styles that change nothing: for text that is not printed for a person, and for tests. */
export const plain: Paint = paint({}, {});

/**
 * `rows` as columns two spaces apart, the last one not padded: the first row is the header, in
 * bold. `tone` may color a cell of the other rows, after it is padded so that columns still line up.
 */
export function columns(rows: readonly (readonly string[])[], p: Paint = plain, tone?: (cell: string, column: number) => Style | undefined): string {
  const widths = rows.reduce((max, row) => row.map((cell, index) => Math.max(cell.length, max[index] ?? 0)), [] as number[]);
  return rows.map((row, line) => row.map((cell, index) => {
    const padded = index === row.length - 1 ? cell : cell.padEnd(widths[index]!);
    const style = line === 0 ? "bold" : tone?.(cell, index);
    return style ? p[style](padded) : padded;
  }).join("  ")).join("\n");
}
