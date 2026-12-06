/**
 * What the files grant reaches on this device: everything the user can, except the cns
 * configuration folder (configDirectory(): ~/.cns, or CNS_CONFIG_DIR), which holds this device's
 * private key and its record of who may do what here, and which no other device needs. The rules
 * are specs/filesgrant.qnt's, and docs/adr/0029-local-secret-reads-and-the-files-grant.md says why.
 *
 * They are pure: they compare real paths, with every symbolic link resolved, that
 * src/files-grant.ts finds on the disk, and say which rule, if any, refuses an operation.
 *
 *   reachRule  guard 1   refuse an operation whose real target is the folder or inside it. For a
 *                        name not there yet, the target is its folder's real path plus the name.
 *   moveRule   guard 2   refuse a rename or move whose source is the folder, inside it or above
 *                        it, or whose destination is inside it.
 *
 * A real path names one node at the moment it is found. A check on paths is a check on the nodes
 * only while the folder stays at its path and what it holds stays in it, which guard 2 keeps
 * (the model's pathStillFindsIt), and only if nothing moves between the check and the act, which
 * src/files-grant.ts keeps.
 */

/** How a platform writes paths: its separator, and whether its file systems ignore letter case. */
export interface PathStyle {
  separator: "/" | "\\";
  /**
   * Compare without letter case. Windows' and macOS's usual file systems ignore it, so ~/.CNS
   * is ~/.cns there; realpath gives the case on disk, and this covers a name not there yet. On a
   * case-sensitive volume of a Mac this refuses a little more than it must, never less.
   */
  caseless: boolean;
}

export function pathStyle(platform: string = process.platform): PathStyle {
  return { separator: platform === "win32" ? "\\" : "/", caseless: platform === "win32" || platform === "darwin" };
}

/** Which rule refused: `inside` and `into` are guard 1 and guard 2's destination, `holds` guard 2's source above the folder. */
export type FilesRule = "inside" | "holds" | "into";

function comparable(file: string, style: PathStyle): string {
  // A root keeps its separator (/ or C:\); any other path is compared without a trailing one.
  const trimmed = file.length > 1 && file.endsWith(style.separator) && !/^[A-Za-z]:\\$/.test(file) ? file.slice(0, -1) : file;
  return style.caseless ? trimmed.normalize("NFC").toLowerCase() : trimmed;
}

/** Whether the real path `target` is `folder`, also a real path, or inside it. */
export function within(folder: string, target: string, style: PathStyle): boolean {
  const outer = comparable(folder, style);
  const inner = comparable(target, style);
  if (inner === outer) return true;
  return inner.startsWith(outer.endsWith(style.separator) ? outer : `${outer}${style.separator}`);
}

/** Guard 1: `inside` when one of `targets`, the real paths an operation reaches, is the folder `config` or inside it. */
export function reachRule(config: string, targets: readonly string[], style: PathStyle): "inside" | undefined {
  return targets.some((target) => within(config, target, style)) ? "inside" : undefined;
}

/**
 * Guard 2, for a rename or move of what `sources` name (the entry itself and what it leads to, as
 * real paths) to the real path `destination`: `inside` for a source in the folder `config`, `holds`
 * for one above it, whose move would carry the folder away from its path, and `into` for a
 * destination in it.
 */
export function moveRule(config: string, sources: readonly string[], destination: string, style: PathStyle): FilesRule | undefined {
  return sourceRule(config, sources, style) ?? (within(config, destination, style) ? "into" : undefined);
}

/** Guard 2's half that needs only the source, which a move checks before it looks for its destination's folder. */
export function sourceRule(config: string, sources: readonly string[], style: PathStyle): FilesRule | undefined {
  if (reachRule(config, sources, style)) return "inside";
  return sources.some((source) => within(source, config, style)) ? "holds" : undefined;
}

/**
 * The refusal's message, which names the rule; `shown` is the path as the device gave it, and
 * `doing` what a folder above the configuration folder is not to be: moved, or for a skill, listed
 * with all it holds. It is a permission error, so cns exits 4.
 */
export function refusalMessage(rule: FilesRule, shown: string, doing = "move"): string {
  switch (rule) {
    case "inside": return `Permission denied: ${shown} is in this device's cns configuration folder, which the files grant does not reach.`;
    case "holds": return `Permission denied: ${shown} holds this device's cns configuration folder, which the files grant does not ${doing}.`;
    case "into": return `Permission denied: ${shown} is in this device's cns configuration folder, which the files grant does not add to.`;
  }
}

/**
 * Whether a device's message is one of these refusals, as it arrives over the link. A folder's
 * listing, a search and a copy of a folder pass over what it refuses, as ~/.cns in a home folder.
 */
export const isConfigRefusal = (message: string) => /Permission denied: .+ this device's cns configuration folder, which the files grant does not /.test(message);

/** A refusal by these rules, so that the audit log can record it where it records no other failure of the call. */
export class ConfigFolderRefusal extends Error {
  constructor(readonly rule: FilesRule, shown: string, doing?: string) { super(refusalMessage(rule, shown, doing)); }
}
