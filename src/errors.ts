import { z } from "zod";

/** A one-line message for people and agents, including validation errors from peers. */
export function errorMessage(error: unknown): string {
  const issues = error instanceof z.ZodError ? error.issues : parseIssues(error instanceof Error ? error.message : String(error));
  if (!issues) return error instanceof Error ? error.message : String(error);
  return issues.map((issue) => (issue.path?.length ? `${issue.path.join(".")}: ` : "") + issue.message).join("; ");
}

// A peer's ZodError arrives as a plain Error whose message is the JSON issue list.
function parseIssues(message: string): { path?: PropertyKey[]; message: string }[] | undefined {
  if (!message.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(message);
    if (Array.isArray(parsed) && parsed.length && parsed.every((issue) => typeof issue?.message === "string")) return parsed;
  } catch { /* Not an issue list. */ }
  return undefined;
}

/** `text` cut to at most `max` characters and "...", between code points, so no surrogate pair is split. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  // A low surrogate at the cut would leave its high one alone at the end.
  const end = /[\uDC00-\uDFFF]/.test(text[max]!) ? max - 1 : max;
  return `${text.slice(0, end)}...`;
}

/**
 * `text` ended as a sentence, with one ".", for more words to follow; one that ends in "...", as
 * shorten() ends a cut one, keeps it, so what was cut still shows.
 */
export const sentence = (text: string) => /\.\.\.$/.test(text) ? text : text.replace(/[.\s]*$/, ".");

/** Text from another machine, made safe to print or log: no terminal control sequences. */
export function printable(text: string): string {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

/**
 * Text from another machine where each character must show as itself, such as a table or a report
 * a person acts on: no control characters, and none of the format and separator characters (such
 * as bidi overrides, isolates and zero-width characters) that would make it read as something
 * else. printable() keeps format characters, so that other output still shows right-to-left text
 * such as session titles.
 */
export function strictlyPrintable(text: string): string {
  return String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
}
