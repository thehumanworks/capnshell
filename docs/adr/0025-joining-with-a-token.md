# ADR 0025: Joining a mesh with its token while no other device is online

- Status: accepted
- Date: 2026-12-01

## Context

Up to cns 2.34.0 a person's device came into a mesh only through a pairing with the admin, and
both had to be online for it: `cns pair` and `cns mesh join NAME --via ADMIN` (ADR 0023) each
reach the admin over a link. Bots (ADR 0006) and sandboxes (ADR 0022) join with a token instead,
with the admin off, but a bot's token is one machine's identity and a sandbox is a guest that
members forget after an hour offline. Neither fits a laptop or a desk that people use and that
should become a member like any other.

Tomas asked for a mesh to have one token that anyone who holds it joins with, with no other
device online: `cns mesh join --name NAME --token TOKEN|-`. The joining device decides what the
mesh may use on it (`cns mesh allow`). The admin can revoke the token and remove any device;
members cannot remove others.

The relay never sees content, so it cannot hold the member list for a device that finds nobody
online. The token has to carry what the device needs.

## Decision

- **One join token per mesh, kept on the admin.** `cns mesh token NAME`, with no BOT, makes it the
  first time: a key pair whose public key the admin lists in the mesh as a token named `join`,
  in the list format reusable tokens already use (version 3, since 2.31.0). The admin keeps the
  private key in `mesh-tokens/NAME` in its configuration directory, a private file, so that it
  can show the token again (`cns mesh token NAME` prints the same key with the newest signed list)
  and recognise the devices that join with it. The token, `cnsjoin1:` and base64url, holds that
  private key, the admin-signed member list and the admin's addresses. It goes alone to stdout.
  `--limit GRANTS` caps what token-joined devices may use on other members; with no limit they get
  what each member allows members.
- **Joining needs nothing online.** `cns mesh join --token -` (stdin, or a hidden prompt at a
  terminal) or `--token TOKEN`, with `--name` (default: the hostname) and `--allow` (default `all`,
  as for every join), checks the list's signature and that it still holds the token, then saves
  on this device: the mesh, a direct pairing with the admin (which may use what `--allow` says,
  as any member), the other members as peers, and a certificate for this device's own key, under
  its name, signed with the token's key. It keeps no copy of the token's key. A device whose
  newer list no longer holds the token refuses it: "The token was revoked".
- **Members let it in as a guest.** The joining device dials the members and shows the
  certificate. A member that has no record of it admits it as it admits a sandbox (ADR 0022):
  when its list still holds the token, under the name it chose, with what the member allows
  members within the token's limit. Nothing new runs on members, so a member on 2.31.0 or later
  does this already; the test runs one on 2.34.0.
- **The admin lists it the first time they meet.** When a device shows a certificate of this
  admin's join token, the admin adds it to the list as a member (under its name, or `name-2` when
  taken; the token's limit as its limit), pairs with it directly, signs the next version and
  passes it on. On the admin it may use what `cns mesh allow NAME` set there: nothing until then,
  as for bots and sandboxes. The admin records `mesh.join` in its audit log. Every member then
  turns the guest into a member, and the device drops its certificate. From then on it is a
  member like any other and stays when the token changes.
- **Revoking and replacing.** `cns mesh token NAME --revoke` takes the token out of the list and
  deletes its key; `--rotate` puts a new key in its place. Devices the admin listed stay, and the
  output names them; guests not yet listed are dropped by each member when it takes the list.
- **Removal stays admin-only.** `cns mesh remove NAME DEVICE` on the admin, as before. Removing a
  device that joined with the token also replaces the token in the same list version, as that
  device could otherwise join again with it; the output says so.
- **Nothing else changes.** The handshake, the `meshes` exchange, the relay and the gateway are as
  they were. No Worker needs a redeploy.

## Consequences

- A person adds a device to a mesh with one command on that device and the token, and the admin
  may be off, asleep or behind a NAT. The device reaches members right away; the admin lists it
  later, with no step from anyone.
- The token is a bearer secret, and it does not expire. With the default `all` that members allow,
  whoever holds it may run commands on every member until the token is revoked. The output and the
  README say to keep it like a password; `--limit` narrows it, and a member that allows less
  (`cns mesh allow NAME shell`) gives less. On the admin, token-joined devices get nothing unless
  `cns mesh allow` there says so.
- A device that joined while only the admin was off reaches the members that are online. If every
  member is off it waits, and nothing is lost: its daemon dials them when they start.
- The admin's identity file was already the root of trust for the mesh; now its `mesh-tokens/`
  file is a second secret on that machine. Losing the admin's machine means revoking the token as
  well as the admin (`cns peer remove ADMIN --everywhere` from a trusted device).
- A member on a cns before 2.31.0 cannot read a list that names a token and leaves the mesh, as
  for reusable tokens; `cns mesh token` says to upgrade members first. A member on 2.31.0 to
  2.34.x lets token-joined devices in, and still does once the admin lists them (tested with
  2.34.0), but keeps each as a guest: it never dials one, and forgets it after an hour with no link
  until it dials again. Upgrading members (`cns upgrade --all`) makes them members there too.

## Alternatives considered

- **The token as a bot token for each device.** One token per device means the admin makes one
  before each join, which is the online step this removes.
- **The relay holds the list or an inbox of joins.** The relay sees no content and holds no state
  per mesh; a list or a join request there would change both.
- **Consensus among members to remove a device.** Tomas allowed it as an alternative to the admin.
  It needs a vote format, a quorum that works when members are offline, and a way to stop one
  member from posing as many. The admin already signs every list; a member that does not trust a
  device can shut it out there with `cns peer remove DEVICE`. Left for a later change if wanted.
- **A join token that the admin approves on first meeting.** Keeps a person in the loop, but the
  device would wait for the admin's person, which is the wait this change removes.
