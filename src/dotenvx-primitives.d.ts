// @dotenvx/primitives ships no types. Only what cns uses is declared: the key pair and sealing
// to it, which are plain JavaScript and so the same on every system.
//
// Its dotenv parser is left out on purpose. `parse` runs `$(...)` substitutions, expands
// `${...}` from the environment and reads `.env.keys` from the working folder while it parses:
// none of which cns may do with a file someone else wrote. cns reads env files itself.
declare module "@dotenvx/primitives" {
  /** A new secp256k1 key pair, or the pair of `privateKey`. Both halves are hex; the public half is compressed (66 characters). */
  export function keypair(privateKey?: string): { publicKey: string; privateKey: string };
  /** `value` sealed to `publicKey` (ECIES): text that starts with `encrypted:`. Sealing twice gives two different texts. */
  export function encrypt(publicKey: string, value: string): string;
  /**
   * What `sealed` holds, opened with `privateKey`. Throws for another key's text and for text
   * that was changed. Text that does not start with `encrypted:` comes back as it is, so check
   * the prefix before calling: a value that was never sealed must not pass for an opened one.
   */
  export function decrypt(privateKey: string, sealed: string): string;
  /** The public half of `privateKey`. */
  export function derive(privateKey: string): string;
}
