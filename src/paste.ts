import { printable } from "./errors.js";

/**
 * Words of commands that cns prints for a person to paste into a shell: shellWord for a device's
 * shell, and pasteWord for this device's, bash or PowerShell. Plain functions, for library code
 * such as copy.ts as well as the commands.
 */

type Shell = "Bash" | "PowerShell";

/** One word for the device's shell, in single quotes, inside which Bash and PowerShell read nothing. */
export function shellWord(word: string, shell: Shell): string {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(word)) throw new Error(`${printable(word)} holds control characters, which cannot go on a command line.`);
  // PowerShell also ends a string at the typographic single quotes; doubling escapes each.
  return shell === "Bash" ? `'${word.replaceAll("'", "'\\''")}'` : `'${word.replace(/['‘-‛]/g, "$&$&")}'`;
}

/** Control characters, and format and line or paragraph separators, such as U+202E, which turns the text after it around. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One word of a command to paste into a shell. A plain word goes as it is and any other in single
 * quotes (shellWord), so a leading ~ stays as typed. A word with control characters, such as a
 * newline, or format characters, such as U+202E, goes as $'...' in bash and in double quotes in
 * PowerShell, each one written as an escape.
 */
export function pasteWord(word: string, shell: "bash" | "pwsh"): string {
  // PowerShell may read --, and a word such as -a.b or -a:b, itself, so those are quoted there.
  const plainWord = shell === "bash" ? /^[\w./:@%+=,-]+$/.test(word) : /^[\w./:+=-]+$/.test(word) && word !== "--" && !/^-.*[.:]/.test(word);
  if (plainWord) return word;
  if (!CONTROL.test(word)) return shellWord(word, shell === "bash" ? "Bash" : "PowerShell");
  if (shell === "bash") {
    const named: Record<string, string> = { "\n": "\\n", "\t": "\\t", "\r": "\\r", "\\": "\\\\", "'": "\\'" };
    const bytes = (char: string) => [...Buffer.from(char)].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
    return `$'${[...word].map((char) => named[char] ?? (CONTROL.test(char) ? bytes(char) : char)).join("")}'`;
  }
  // PowerShell also ends a double-quoted string at the typographic double quotes, U+201C to U+201E.
  const named: Record<string, string> = { "\n": "`n", "\t": "`t", "\r": "`r" };
  const code = (char: string) => {
    const point = char.codePointAt(0)!;
    return point > 0xffff ? `$([char]::ConvertFromUtf32(0x${point.toString(16)}))` : `$([char]0x${point.toString(16).padStart(2, "0")})`;
  };
  return `"${[...word].map((char) => named[char] ?? (/[`"$“-„]/.test(char) ? `\`${char}` : CONTROL.test(char) ? code(char) : char)).join("")}"`;
}
