# ADR 0031: A second key for a device's secrets

- Status: accepted
- Date: 2026-12-06

## Context

Mesh secrets (ADR 0007) are kept on each device as copies: the owner's signed record, whose value
is encrypted under a key per version, and that version key sealed to the device's identity key.
The identity key is a text file in the same configuration directory. Whoever copies the directory,
or a backup of it, or the disk, opens every secret.

Keeping the identity key in an operating system keychain would not work everywhere cns runs:
Linux servers and containers often have none, Windows and macOS differ, and the compiled binary
cannot load a native module. A second key is needed that is not readable from the disk, and that
works the same on macOS, Linux and Windows, in no keychain, with no native module or shell tool.

The rules are `specs/protect.qnt`, checked by TLC; `src/protect.spec.test.ts` replays its runs
against `src/protect-rules.ts`.

A second key on the device is not enough while other members seal what they send it to its
identity key: whoever copied the identity file asks them for copies as the device and opens them.
They must seal to the secrets key instead, and the device cannot settle which key that is by
itself, since whoever holds its identity can say anything it says. Those rules are
`specs/trust.qnt`; `src/trust.spec.test.ts` replays its runs against `src/trust-rules.ts`.

## Decision

- **A second key pair, for secrets only.** `cns secret protect` makes a secp256k1 pair with
  `@dotenvx/primitives` (plain JavaScript, bundled into the binary). The public half and the
  private half wrapped under a passphrase are the file `secrets-key` in the configuration
  directory, a private file: Argon2id (libsodium `crypto_pwhash`, at its moderate limits) turns
  the passphrase into a key, and `crypto_secretbox` seals the private half with it. The file's
  limits on the Argon2id cost are checked when it is read, so a changed file cannot make unlock
  run for hours. With `--key-env` there is no passphrase: the private half is printed once, kept
  nowhere on the device, and given to the daemon as `CNS_SECRETS_KEY`. The daemon removes the
  variable from its environment as it starts, and no program cns starts gets it, whatever the
  environment it starts from or a caller sends: every command, session, holder and shell is
  started with `programEnv` (program-env.ts), and `--env` refuses to name it. The variable's
  text stays in the daemon's initial environment block, which the operating system shows to
  programs of the same user (`/proc/PID/environ`, `ps eww`): no worse than the service file or
  shell that holds it, and within the limit below.
- **The key in a variable outlives the daemon's own restarts.** Such a device is a machine
  nobody types at, which upgrades itself (`cns upgrade --auto on`); a restart that locked it
  would leave it locked until someone came. Every restart cns does itself (the upgrade's,
  `cns daemon restart`, one a paired device asks for) goes through the restart worker, one
  process between the two daemons (commands/secrets-restart.ts): it takes `CNS_SECRETS_KEY` out
  of its own environment as it starts; just before the daemon stops, it asks it for the key
  (`secretsHandOver`), which the daemon gives only when the key came from the variable and is
  held now, and then locks, so one daemon holds it at a time; a daemon the worker starts itself
  gets the key in its environment, set by the code that starts it. A daemon its service starts
  (`systemctl restart`, launchd) gets the service's environment, which the worker cannot set
  without writing the key into the service's file or into the service manager's own
  environment, which every later service would inherit: there the worker unlocks the new daemon
  over its control connection instead, as `cns secret unlock` does, once it answers with this
  device's identity. The same call carries an unlock with an end, for the time left, which an
  environment cannot, and gives the key back to the old daemon when the restart fails and that
  one still answers. Never on disk, never on a command line, never to another program. A stop,
  a reboot or a start by the service on its own is a start without the key: the daemon comes back
  locked, says so in its log and in `cns secret status`, and waits for
  `CNS_SECRETS_KEY=... cns secret unlock`. A passphrase device's opened key is never handed on:
  it restarts locked. The call gives the key to whoever holds the control connection's token,
  which is the same user, who can already read it from the daemon's environment block; a
  restart from a cns before this one hands nothing on.
- **The file says the phase.** `protecting`, `protected` or `unprotecting`; no file is the device
  that was never protected. A `protect` or `unprotect` that stops halfway says so, and running it
  again goes on from where it stopped.
- **A copy holds its version key in one form.** Sealed to the identity, in the existing `key`
  field; or sealed to the secrets key, in a new field `locked`: `{ to, key }`, the public half
  and the ECIES text that starts with `encrypted:`. The prefix is checked before decrypting,
  as the package passes text without it through unchanged. A new field, rather than new text in
  `key`, means a cns from before it rejects such a copy as unknown instead of taking text sealed
  to another key for one sealed to its identity.
- **Protect writes the key first.** The key file, synced, goes to disk before a single copy is
  sealed to it; then each copy's version key is opened with the identity and sealed to the
  public half, each copy saved as it goes, only if the file is still the one read; then the
  phase becomes `protected`. A copy that arrived sealed to the identity meanwhile is sealed on
  the next pass. The daemon does this when it runs, as it also stores what arrives; else the
  command does.
- **Only the daemon opens a value once protect has begun.** `cns secret unlock` asks for the
  passphrase, opens the private half in the command, and hands the daemon the private half, not
  the passphrase, over its loopback control connection (ADR 0003). The daemon holds it for
  `--for` (8 hours by default, at most 7 days); `cns secret lock`, the timer and the daemon
  stopping forget it, and each use first checks the clock, so a machine that slept past the time
  is locked. Every read, from `openFound` in the CLI, `cns run --secret` and the programs a
  paired device starts here with `secrets`, asks the daemon, which refuses while locked:
  `secrets are locked. Run: cns secret unlock`. A device that is not protected opens values in
  the command, as before, with no daemon. The read's audit entry (ADR 0029) is written by the
  process that asks, with its own callers, before it asks the daemon: no entry, no request; a
  refusal ends the read `refused` with the daemon's reason. `--env` references and `inject` also
  ask whether secrets are locked before each reference and again just before the command starts
  or the file is written (specs/refs.qnt, specs/inject.qnt); a protected device whose daemon is
  not running counts as locked.
- **Locked, the device keeps receiving.** A copy that arrives sealed to the identity is checked
  as before and sealed to the secrets key at once, which needs only the public half; so is a
  secret set here. A copy that arrives sealed to the secrets key (what peers send once
  `cns secret trust` exists) cannot be checked while locked: it waits in `secrets-inbox/`,
  at most 512, each once, and is checked at the next unlock, so a copy that does not open never
  replaces one that can be read. Passing copies on to peers needs the version key, so a locked
  daemon offers only what needs none (removals) and the rest after the next unlock.
- **A lost passphrase is a reset.** `cns secret protect --reset` makes a new key; every copy
  sealed to the old one is dropped, and other readers send those secrets again. It first names
  the secrets no other device can read, which are lost. It is refused while unlocked, when the
  passphrase is evidently not lost.
- **Unprotect** needs the device unlocked: it checks what waits, seals every copy to the identity
  again, saving each, and deletes the key file last.

### Which key other members seal to

- **The device announces, the admin endorses.** A protected device signs, with its identity, a
  statement of its secrets key's public half and the time (`cns-secrets-key-1`); after
  `unprotect`, one that it has none. A device never protected announces nothing. The mesh's
  admin signs endorsements (`cns-secrets-endorsement-1`): mesh, device, key or none, a number,
  and whether its daemon made it by itself or a person did. Its daemon endorses the first key a
  member announces by itself, as soon as it hears it: number 1, never none. Every later change
  is number + 1 and is made only by `cns secret trust DEVICE` on the admin, which shows the key
  endorsed and the one announced, and asks; without a terminal, `--key FINGERPRINT` names the
  key. The fingerprint is compared with the one `cns secret status` shows on the device in hand.
- **Members keep the newest.** Daemons swap statements over the links they already keep, with a
  new call, `secretKeys`, after the member lists and before the secrets; any member passes on
  what it has heard, none can make one. Each device keeps per mesh, in `secrets-trust/MESH`: the
  newest endorsement per member, taken only when its number is higher than the one held; the
  last 4 keys each member announced; and the number each member last said it goes by for this
  device. A member listed in the mesh, not the gateway and not a sandbox, gets an endorsement;
  one signed by anyone but the admin, for another mesh, or for a device not listed is dropped.
  A file that cannot be read stops sealing for that mesh rather than fall back to the identity.
- **Sealing follows the endorsement, whoever asks.** Passing a secret on, a member seals the
  version key to the endorsed key in the `locked` form, else to the identity as before.
  `cns mesh list` shows each member's endorsed key and the keys waiting for a person;
  `cns peers` the key this device seals each member's secrets to; `cns secret list` which
  members seal to this device's key, and which not yet.
- **The device says what is left to do.** `protect` names the members that have not shown they
  run a cns that seals to secrets keys; `protect --reset` and `unprotect` end by saying to run
  `cns secret trust DEVICE` on the admin, and why: until then members seal to the old key, which
  the device can no longer open, and it drops such copies; they arrive once the new key is
  trusted.

## Consequences

- A copy of the configuration directory, identity key included, opens no secret without the
  passphrase or the variable. That is what this protects against.
- It does not protect against a program that runs as the person while the device is unlocked: it
  can ask the daemon as `cns secret get` does.
- Someone with a copy of the identity key who asks members for copies as the device gets copies
  sealed to the endorsed key, which they cannot open, once the members have heard the
  endorsement. Until a member hears it, and always for a member on a cns from before this, copies
  are sealed to the identity. The protected device seals those again as they arrive.
- If the identity was copied before the device was protected, the copier can announce a key
  first and have it endorsed. The owner's `protect` then says another key is endorsed, and a
  person settles it with `cns secret trust`. A member that never heard the newer endorsement can
  still be shown the older one.
- Everything rests on the person comparing fingerprints. A fingerprint is 48 bits, few enough
  that someone can make a key that shows the same one: when two announced keys show one
  fingerprint, `cns secret trust` lists both and takes only the full key, which
  `cns secret status --json` shows as `publicKey`. The copier can keep announcing keys; the admin
  keeps the last 4 per device and shows every one announced since the endorsed key, and a key a
  person replaced is shown again only when announced again (`--key` still names it, to undo a
  mistaken trust).
- The admin's identity is the root of the mesh, as before: whoever holds it can endorse keys.
  An endorsement is for one mesh; a device in two meshes is endorsed in each.
- A secret only this device reads is lost with the passphrase. `protect` says so before it asks
  for one, and `--reset` names them.
- While locked, the device passes on nothing that needs its key. When it is the only member online
  with a secret, the others get it after the next unlock.
- The daemon must be the same cns: an older one rejects copies in the new form, and its pruning
  deletes what it cannot read. `protect` refuses while an older daemon runs, and the README says
  not to run an older cns on a protected device.
- JavaScript cannot overwrite a string, so the private half the daemon held is gone once the
  runtime reclaims it, not at the moment of `lock`. Version keys and values are wiped as before.
- The passphrase's strength is the defence against guessing; Argon2id makes each guess cost
  about a second and 256 MiB.

## Alternatives considered

- **The operating system keychain.** None on most Linux servers and containers, different on each
  system, and a native module or a shell tool from the compiled binary. The same file works
  everywhere.
- **Wrapping the identity key itself under the passphrase.** The daemon needs the identity to link
  to other devices without a person; a locked device would be offline. A key for secrets only
  leaves linking alone.
- **Opening values in the command, with the passphrase each time.** Every `get` and `run` would ask
  for it, and the programs a paired device starts here could never read one. Holding the key in
  the daemon for a set time is what `ssh-agent` and `gpg-agent` do.
- **Sealing new arrivals while locked by keeping them as they came, sealed to the identity, until
  the next unlock.** A copy of the disk would then open them; sealing to the public half needs no
  unlock.
- **Members seal to the key the device names when it asks.** The copier of the identity names
  theirs. The endorsement settles the key apart from whoever asks.
- **The admin endorses every key by itself.** The copier's key would be endorsed the moment it was
  announced. Only the first is automatic, as a member's first listing is.
- **Endorsements inside the signed member list.** Every member list would change on each key
  change, and older daemons and the gateway parse that list strictly. A separate call, which a
  cns from before this does not answer, leaves both alone.
- **Telling members on an older cns apart by version number.** A device says which cns it runs
  only while linked. What each member last told this device it goes by, recorded as they swap
  statements, is what `protect` reports.
