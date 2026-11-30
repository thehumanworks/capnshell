# ADR 0022: Reusable tokens for sandboxes

- Status: accepted
- Date: 2026-11-30

## Context

A script that creates sandboxes, such as agents' containers or CI jobs, wants to put each one
in a mesh with the same command, changing only the sandbox's id. A bot token (ADR 0006) is one
device: each sandbox would need a new `cns mesh token` on the admin, and a sandbox that dies
stays listed for good. ADR 0006 turned down one token for many machines because each machine
was then a member nobody named. Here each machine names itself, members tell them apart by that
name, and the admin keeps the one thing it names: the token.

On 2026-11-15 the owner chose how sandboxes should join: with one reusable token while the
admin is off, each with its own key, by a certificate the token signs and members accept in
the handshake; they read the mesh's secrets, and members forget them after a time offline.

## Decision

- **Minting.** `cns mesh token MESH NAME --reusable` runs on the admin. It makes
  a key pair and adds a token entry to the member list: the public key, NAME, the `--limit` and
  the minutes after which members forget an offline sandbox (`--forget-after`, 60 by default, at
  most a week). `--allow`, what members may use on each sandbox, is `all` unless it says less,
  as for a bot token. It prints the private key with the signed list, the admin's addresses and the
  allow as `cnsbot2:` and base64url JSON, the same fields as a bot token, and keeps no copy. A
  mesh lists at most 8 tokens. `--code` and `--expires` are refused: the token is for scripts.
- **List format 3.** A list that names a token is of `v: 3`. A member on a cns that reads only
  formats 1 and 2 refuses it and leaves the mesh, as one that reads only format 1 leaves a mesh
  with a gateway (ADR 0009): it never admits sandboxes it cannot check. A list without tokens is
  written in the lowest format that holds it, so revoking the last token lets older members back.
  Token names and keys share one namespace with members' names and keys.
- **A sandbox's first start.** With the token in `CNS_TOKEN`, any cns command on a machine with
  no identity makes a new key, and signs a certificate with the token's key: `{v: 1, mesh,
  admin, token, key, name}` under the context `cns-mesh-cert-1`. `name` is `CNS_NAME`, else the
  hostname, and must be a valid device name. It saves the mesh with the list and the certificate,
  and a record of every listed member, the admin too, with what the token allows members. The
  token's private key is not saved. A machine that is already a cns device refuses, as for a
  bot token; one that already joined with this token goes on under the name it joined with.
- **The handshake.** A sandbox shows its certificate in its hello (`cert`) when it dials a
  listed member. Both signatures cover it, so it cannot be swapped in flight; a hello with both
  an invite and a certificate is refused. A responder that has no record of the key passes the
  certificate to `admitSandbox` (mesh.ts), which admits it only when the certificate is the
  token's and for this key, this device is in that mesh and its list still holds the token, and
  the name is free here. A name held by an *offline* sandbox of the same token goes to the new
  one, as a sandbox started again under the same id; one held by an *online* one, by any other
  device, or by a listed member or token, is refused with what to do. Each device keeps at most
  64 sandboxes per token. An admitted sandbox is saved as a mesh record with `sandbox: {token,
  seen}`, granted what this device allows members, within the token's limit. The admin need
  not be online, and the list does not change. On the admin, members and bots use their
  pairings, so its `cns mesh allow` (refused there before 2026-11-30) sets only what sandboxes
  may use there: nothing until the owner sets it. `cns mesh token --reusable` refuses `--grant`,
  which gives a one-bot token's bot grants on the admin, because the admin's allow covers every
  token of the mesh.
- **Who dials whom.** Members never dial sandboxes; sandboxes dial members. Sandboxes do not
  link to each other.
- **Forgetting.** `seen` is updated when a link to the sandbox begins and when it ends. A member
  forgets a sandbox that has had no link for the token's forget time, checked every minute and
  counted from the start of the member's daemon at the earliest, so a member that was off does
  not forget every sandbox the moment it starts. A forgotten sandbox that still has the token
  comes back the next time it dials.
- **Secrets.** Sandboxes read the mesh's mesh-wide secrets (ADR 0007): a member seals its copies
  for the sandboxes it has records of, as for members. A sandbox sets none and carries none to
  others, and `cns secret set --device` refuses a sandbox's name.
- **Revoking.** `cns mesh remove MESH NAME` with the token's name drops the token from the list.
  Members drop every record of its sandboxes when they take the list, and offer it to each linked
  sandbox first, for up to two seconds, so that it leaves the mesh too. `cns mesh remove` with a
  sandbox's name explains that a sandbox goes with its token. `cns peer remove NAME` shuts one
  sandbox out of one device.
- **Installing.** Each release carries `install.sh` (scripts/install.sh, with the release's tag
  written in by release.yml). It picks the archive for the OS and CPU, checks it against
  `SHA256SUMS`, installs `cns` to `/usr/local/bin` (root) or `~/.local/bin`, and runs `cns up`
  when `CNS_TOKEN` is set. `CNS_VERSION` and `CNS_INSTALL_DIR` override.

## Consequences

- Whoever has the token can add sandboxes with any name not taken, until the token is revoked,
  with no device online and nothing announced. Each gets what members allow members, within
  the token's limit, and reads mesh-wide secrets. As members allow `all` by default, that is a
  shell on each of them unless the token's `--limit` says less. A mesh of its own for sandboxes,
  or a narrow `--limit`, keeps that small.
- A sandbox cannot be revoked alone across the mesh, as the token can make another; revoking
  the token ends all of them.
- Forgetting is not revoking.
- Members must run a cns that reads format 3 before a token is minted, or they leave the mesh.
  `cns mesh token --reusable` warns about this.
- The handshake changes only for a hello that carries a certificate; every other handshake signs
  exactly what it did before, so older devices are unaffected. The relay and gateway are
  unchanged.

## Alternatives considered

- **Registration through the admin**: a sandbox asks the admin to list it. The admin would have
  to be online, every sandbox would change the list, and dead sandboxes would need the admin to
  remove them. Chosen against on 2026-11-15.
- **Sandboxes as listed members** with the token's key in the list: the 64-member cap and every
  list version would move with each sandbox.
- **Expiry on tokens and certificates**: left out, as the owner finds time limits friction.
