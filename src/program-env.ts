/**
 * The environment of the programs cns starts: commands, sessions and shells, here and for paired
 * devices (shell.ts, pty.ts, held-sessions.ts, cns secret run, cns open).
 *
 * CNS_SECRETS_KEY holds the private half of this device's secrets key, for a daemon on a machine
 * nobody types at (cns secret protect --key-env, secrets-key.ts). The daemon takes it out of its
 * own environment as it starts, and no program cns starts ever gets it: not from this process's
 * environment, where a person may have exported it, and not from the variables a caller sends,
 * which a paired device chooses.
 */

/** The variable that holds the private half of this device's secrets key. */
export const SECRETS_KEY_VARIABLE = "CNS_SECRETS_KEY";

/** Whether `name` is CNS_SECRETS_KEY, in any case, as Windows reads variable names. */
const isSecretsKey = (name: string) => name.toUpperCase() === SECRETS_KEY_VARIABLE;

/** `env` without CNS_SECRETS_KEY, for a program cns starts. */
export function programEnv<T extends Record<string, string | undefined>>(env: T): T {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isSecretsKey(name))) as T;
}
