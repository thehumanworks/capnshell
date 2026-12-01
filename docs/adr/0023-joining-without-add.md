# ADR 0023: Joining a mesh without the admin's add

- Status: accepted
- Date: 2026-12-01

## Context

Up to cns 2.33.0 a device came into a mesh in three steps: it paired with the admin, someone ran
`cns mesh add NAME DEVICE` on the admin, and then `cns mesh join NAME --via ADMIN` on the device.
Once the admin's list held the device, the rest already happened by itself: every member took the
new list over its daemon links, saved the device as a peer and dialed it, and a member that was
away did so when it next linked to any member (ADR 0005). Checked with real daemons before this
change: a member reached the new device within a second of its join, and one that was off when
the device joined reached it once it started again, with nothing run on it.

So the step people noticed was the one on the admin. `cns mesh join` refused until the admin's
person had run `cns mesh add`, often on another machine, and the refusal said to go and do that.

## Decision

- **The join asks the admin.** `cns mesh join NAME --via ADMIN` first fetches the lists as before.
  When the admin's list of NAME does not hold this device, it calls `joinMesh(NAME)` on the shell
  the admin offers it. The admin lists the device as `cns mesh add` would: under the admin's name
  for it, with up to 16 of the addresses it saved for it, and no limit; it signs the next version,
  saves it and offers it to every linked device (`meshesChanged`), then answers with the signed
  list. The joining device takes that list only when the admin it expected signed it, for NAME,
  and it holds this device, then saves the mesh with its own `--allow` as before. The members take
  the new version as they take any other: no step runs on them or on the admin.
- **Only a device that may use the admin's shell.** `joinMesh` needs the `shell` grant on the
  admin, which `GrantedShell` checks as it checks `run`. A device with that grant can run any
  command on the admin, `cns mesh add NAME ITSELF` included, so being listed on asking lets it do
  nothing it could not do already: no access widens. A pairing gives `all` by default, which holds
  `shell`, so a device paired the usual way joins in one step. A device the admin granted less,
  such as only `files`, a bot (granted nothing on the admin unless `--grant` says so) or the
  gateway, is refused, and the join says to run `cns mesh add` on the admin first. The admin
  also lists only a device paired with it directly (not one it knows through a mesh), only in a
  mesh it runs, not past 64 members, and not under a name the list gives another member or token.
- **Recorded.** Each ask goes in the admin's audit log as `mesh.join` with the mesh's name, a
  refusal with its reason, and the admin's daemon log says which device it listed.
- **Nothing else changes.** The list format, the handshake, the `meshes` exchange, the relay and
  the gateway are as they were. `cns mesh add` stays for devices without `shell` on the admin, for
  `--limit`, and for the gateway. What each member allows (`cns mesh allow`) and the admin's
  limits apply to a device that joined this way as to any other.

## Consequences

- One `cns mesh join` on a device paired with the admin puts it in the mesh, and every member,
  online or not, gets it as a peer without a step of its own.
- On the admin, granting a device `shell` also lets it join every mesh the admin runs. That was
  already so, through `cns run ADMIN -- cns mesh add`; now it is one command, said in the README.
- An admin on a cns from before 2.34.0 answers no `joinMesh`; the join then says its cns is too old
  and to run `cns mesh add` there, or upgrade it. Members need no upgrade: the list is the same.
- The admin's daemon now writes a mesh file, as the CLI does. Each change is read, made and written
  with no wait between, so two asks never interleave; a `cns mesh add` typed on the admin at the
  very same moment can still race with one, as two `cns mesh add` could before.

## Alternatives considered

- **List any device paired with the admin.** One step for every pairing, but a device the admin
  trusted with only `files` would get, on every member, what that member allows members, `all` by
  default. That widens access the admin's person never chose.
- **A join request the admin's person approves.** Keeps a person in the loop, but it is the same
  extra step on the admin that this removes.
- **A mesh flag that opens it to paired devices.** One more setting to know about, and it would
  let in devices without `shell` there, as the first alternative does.
