import { readEnvFile, type EnvEntry } from "../env-file.js";
import { errorMessage } from "../errors.js";
import { MAX_VALUE_BYTES, secretNamePattern } from "../secrets.js";
import { meshToSet, memberKey, setup, settable, share } from "./secret-cli.js";

/**
 * `cns secret import FILE [--only PATTERNS] [--exclude PATTERNS]`: one secret per variable of an
 * env file, read by cns's own reader (env-file.ts), which runs and expands nothing. Each is set
 * as cns secret set sets one: the same mesh, the same names and the same refusals. Names are
 * printed, never values, and the file is not changed.
 */

export interface ImportOptions { mesh?: string; device?: string; state?: string; only?: string[]; exclude?: string[] }

/** --only and --exclude: names or patterns with * and ?, separated by commas or given again. */
function patterns(flag: string, values: readonly string[] | undefined): { text: string; test: (name: string) => boolean }[] | undefined {
  if (values === undefined) return undefined;
  const texts = values.flatMap((value) => value.split(",")).map((part) => part.trim()).filter(Boolean);
  if (!texts.length) throw new Error(`${flag} needs a variable's name, or a pattern such as 'AWS_*'.`);
  return texts.map((text) => {
    if (!/^[A-Za-z0-9_.*?-]+$/.test(text)) throw new Error(`${flag} ${text} is not a name or a pattern: letters, digits, _, and * or ? for any characters or one.`);
    const pattern = new RegExp(`^${text.replace(/[.-]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);
    return { text, test: (name: string) => pattern.test(name) };
  });
}

/** Why `set` would refuse `entry` before it looks at the mesh, or undefined. */
function refusedEntry(entry: EnvEntry): string | undefined {
  if (!secretNamePattern.test(entry.name)) return "a secret's name has letters, digits and underscores, up to 128, and does not start with a digit";
  if (entry.value === "") return "its value is empty";
  if (Buffer.byteLength(entry.value) > MAX_VALUE_BYTES) return `its value holds more than ${MAX_VALUE_BYTES} bytes`;
  return undefined;
}

/** `cns secret import FILE`. Exit status 1 when one variable or more was refused; the others are set. */
export async function importSecrets(file: string, options: ImportOptions): Promise<void> {
  // A variable given twice is set once, to its last value, as --env-file reads it.
  const entries = new Map<string, EnvEntry>();
  for (const entry of readEnvFile(file)) { entries.delete(entry.name); entries.set(entry.name, entry); }
  const only = patterns("--only", options.only);
  const exclude = patterns("--exclude", options.exclude);
  for (const pattern of only ?? []) {
    if (![...entries.keys()].some(pattern.test)) throw new Error(`--only ${pattern.text} names no variable of ${file}. Nothing was set.`);
  }
  const chosen = [...entries.values()].filter((entry) => (!only || only.some((pattern) => pattern.test(entry.name))) && !exclude?.some((pattern) => pattern.test(entry.name)));
  if (!chosen.length) throw new Error(`${file} has no variable to import${only || exclude ? " among the ones --only and --exclude leave" : ""}. Nothing was set.`);
  const identity = await setup();
  const state = meshToSet({ ...options.mesh === undefined ? {} : { mesh: options.mesh }, name: file }, identity.publicKey, (mesh) => `cns secret import ${file} --mesh ${mesh}`);
  const mesh = state.name;
  const device = options.device === undefined ? undefined : memberKey(state, options.device);
  let set = 0;
  let refused = 0;
  for (const entry of chosen) {
    const where = `${entry.name} (${file}, line ${entry.line})`;
    let why = refusedEntry(entry);
    if (why === undefined) {
      try {
        const setting = settable(identity, state, entry.name, device, options.device);
        const value = Buffer.from(entry.value);
        setting.keep(value);
        value.fill(0);
        set++;
        console.log(`${setting.changes ? "Changed" : "Set"} ${entry.name}`);
        continue;
      } catch (error) { why = errorMessage(error).replace(/\.$/, ""); }
    }
    refused++;
    console.error(`Not set: ${where}: ${why}.`);
  }
  const readers = device === undefined ? `every member of ${mesh}, now and later` : `${options.device} and this device only`;
  console.log(`Set ${set} ${set === 1 ? "secret" : "secrets"} on ${mesh}${set ? `, readable by ${readers}` : ""}.${refused ? ` ${refused} not set.` : ""} ${file} was not changed.`);
  if (refused) process.exitCode = 1;
  if (!set) return;
  const hint = await share(options);
  console.log(hint ?? "Members linked now get them within seconds; others when they next link to any member.");
}
