# ADR 0018: A device's folder as a drive

- Status: accepted (option A for MOVE, chosen by the owner on 2026-11-29; DELETE refused until ADR
  0017's removeFile is decided)
- Date: 2026-11-29

## Problem

To edit a file on studio in your own editor, you `cns cp` it here and back and lose track of the
current copy. `cns mount studio:~/projects` would serve that folder on loopback as a WebDAV drive that
Finder, Explorer and Linux file managers mount without drivers. Reading, writing and making folders
need only `files` calls that exist; MOVE (every rename, and many editors' saves) and DELETE do not.

## What every option shares

- **The command.** `cns mount DEVICE:PATH [--local PORT]`, PATH as cp reads it (`~` is the device's
  home), a folder there, which may be a link. It listens on 127.0.0.1 only, port 4918 by default;
  stdout gets the URL, the password and how to mount, stderr the status lines, as `cns forward`'s.
  Each request becomes the files calls cp makes, over the daemon's lent link or its own
  (`openDeviceLink`): `stat`, `readdir`, `readFile` (1 MiB), `writeFileAt` with `part`, `renameFile`,
  `mkdir`, `setModified`, each checked by `GrantedShell` as today; no new grant. 8 requests at a time.
- **The subset**, hand-written (~380 lines) on `Bun.serve`, which takes every WebDAV method and chunked
  bodies (Finder's PUT), checked on Bun 1.4.4; npm's servers would need an adapter about as large.
  - `OPTIONS`: `DAV: 1, 2`, `MS-Author-Via: DAV`. `PROPFIND` Depth 0 or 1 (infinity is 403): `readdir`,
    then `stat` per entry, 64 at a time, with the same properties whatever is asked: `resourcetype`,
    `getcontentlength`, `getlastmodified`, `getetag` (size, mtime), `supportedlock`.
  - `GET`, `HEAD` with one `Range` (several get the whole file); `PUT`, below; `MKCOL` is `mkdir` once
    the parent is known (409 without one, 405 if the name is taken).
  - `LOCK`, `UNLOCK`: Finder mounts a server without locks read-only, and Office asks for them. Each
    gets a new token and its timeout (an hour at most) and succeeds; none is enforced, as it would lock
    nothing on studio. A LOCK on a missing name makes an empty file by a safe save (RFC 4918).
  - `PROPPATCH`: 200 for all, none kept, but Explorer's `Win32LastModifiedTime` goes to `setModified`.
    `COPY` of a file reads and writes it through the link; of a folder, 403. Others are 405.
- **Paths and links.** Names come from the URL, decoded once. Empty names, `.`, `..`, NUL and `/` are
  400, and on a Windows device so are names it cannot hold (`\ : * ? " < > |`, control characters, a
  trailing dot or space, CON and the like), so none names an NTFS stream. Links, pipes and devices are
  left out of listings and are 403 wherever a path ends at or goes through one: each folder below the
  root is checked with `stat` first (pipelined, one round trip), and real folders are remembered 2 s.
  The device's calls follow links, so a program on studio that swaps in a link between check and call
  redirects that call; it runs as that user already. `.*.cns-part` names are hidden and 404.
- **Saves.** A PUT streams into `.NAME.cns-part` beside NAME, 4 MiB per `writeFileAt`, and `renameFile`
  with its size puts it in place (ADR 0013): never half-written, permission bits kept, a file this user
  may not write refused (403). One PUT per name at a time; one cut off leaves its hidden partial copy
  to the next save. Where none can be made, NAME is written in place and stderr says so, as by cp.
- **Two writers.** The last save wins, whole: nobody reads half a save or a mix of two. Clients send no
  version with a save, so the mount cannot tell an editor that re-read the file from one that did not,
  and refusing on a changed mtime would fail right saves. A client that sends `If-Match` or
  `If-Unmodified-Since` gets 412 when it no longer holds, checked with `stat` before `renameFile`.
- **Caching and size.** Listings and stats are kept 2 s (Finder asks for a folder many times a second)
  and dropped for what this mount changes; contents never. Bodies stream both ways, at most 4 MiB held
  per request; a file that shrinks under a GET ends it. About 20 MiB/s at 50 ms, as cp.
- **macOS.** Finder > Go > Connect to Server. Finder writes `._NAME` (extended attributes) beside each
  file and `.DS_Store` in each folder: those names live in the mount's memory (1 MiB each, 16 MiB in
  all, then 507), never touch studio, whose own are hidden, and go when the mount ends. Finder reads
  files for icon previews (View Options turns them off) and deletes on a network drive at once.
- **Windows.** Explorer's WebDAV client, the WebClient service, was deprecated in November 2023 and no
  longer starts by default: `net use * http://127.0.0.1:4918/ /user:cns *` asks for the password
  (`net start webclient`, as administrator, if the folder "is not valid"). WebClient sends Basic only
  over HTTPS unless the registry's `BasicAuthLevel` is 2, but does Digest over HTTP: hence Digest. It
  refuses files over 50,000,000 bytes and listings over 1,000,000 bytes (~2,500 entries) until an
  administrator raises `FileSizeLimitInBytes` (4294967295 at most; nothing over 4 GiB passes) and
  `FileAttributesLimitInBytes` under `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters` and
  restarts it. The mount says so once when `Microsoft-WebDAV-MiniRedir` hits either; it sets neither.
- **Linux, WSL, NixOS.** GVFS managers and `gio mount`: `dav://127.0.0.1:4918/` (NixOS needs
  `services.gvfs.enable`); Dolphin: `webdav://`; davfs2 as root. Under WSL, WSLg's file managers mount
  it as on Linux, and Explorer reaches it through WSL's localhost forwarding, on by default.
- **Authentication.** Every request, OPTIONS too, needs the password: 128 random bits as 22 characters,
  new for each mount, only in memory, printed once. Digest (MD5, `qop=auth`, a nonce that is an HMAC of
  its time, stale after 10 minutes) is offered first, which Finder, WebClient, GVFS, KIO, davfs2 and
  curl speak; Basic second. Any user name is taken, as WebClient may add a domain. A 401 never closes
  the connection: WebClient answers Digest only on the connection that was challenged. A request with
  an `Origin`, or a `Host` other than `127.0.0.1:PORT` or `localhost:PORT`, is 403: no DNS rebinding.
- **When the link drops.** It relinks with forward's backoff (0.5 s doubling to 15 s) while the device
  is only unreachable, and says so. A request waits up to 10 s for a link, then gets 503 with
  `Retry-After: 5`. Reads whose headers were not sent are tried again on the new link; writes never
  are, and the client saves again; a GET under way is cut off.
- **Stopping.** As forward: 1 when the first attempt fails (no such folder; port in use, `--local
  14918`), 3 when the device no longer accepts this one or was removed here, 4 when it no longer grants
  `files` (that request is 403; stderr `cns: studio no longer lets this device use its files. To allow
  it, run on studio: cns peer grant laptop files`), 130, 143, 129 on signals. Eject the drive first.
  A device without `renameFile` in `features` gets saves written in place, said once, as by cp; with
  one that lacks the option's call, MOVE or DELETE is 403, saying to run `cns upgrade studio`.
- **Audit.** The device's lines for files calls, as today: `file.read` per file (contiguous parts are
  one line), `file.write` of `.NAME.cns-part` and `file.rename` of NAME per save, `file.mkdir`, and the
  option's `file.move` or `file.remove`. Listing leaves none, nor does a mount (ADR 0017's reason).
- **A local process and the port.** Any process here, any user's, can connect; without the password
  every request is 401, and 128 bits are not guessed. Digest never sends it; Basic does, over loopback,
  which only an administrator can watch. A process of this user gains nothing: it can run cns itself.
  Another user who learns it (scrollback, a screen share, a keychain item) reaches the folder as this
  device's `files` does until the mount ends, audited as this device. A taken port fails the mount.

## Options for MOVE

DELETE uses ADR 0017's `removeFile(root, relative)` however that card goes, so one decision covers
deletes for both and this card adds only MOVE. Under its A, unlinked; a folder bottom up, if it holds
only files and folders, at most 1,000, checked before anything goes. Under its C, moved into
`ROOT/.cns-trash/TIME/`, hidden here, a checked rename `moveFile` can share. Under its B, 403 with
`cns run studio -- rm -- 'PATH'` on stderr.

- **A. `moveFile(root, from, to, { overwrite })` for files and empty folders (recommended).** One
  `rename` within one root: `from` a regular file this user may write (`writable()`, as renameFile's
  target) or an empty folder; `to` missing or, with `overwrite`, a regular file this user may write,
  never a folder; every folder below root on both paths a real one (`lstat`, as removeFile), never a
  link or junction; never across disks (EXDEV is refused); Windows' busy renames retried. Audited as
  `file.move` with both names, listed in `features`. It covers saves that rename (a temporary file
  over NAME, as Office and JetBrains' safe write do, macOS apps through `.TemporaryItems`; NAME to a
  backup first, as Emacs), renames, drags between folders, and New Folder, which Finder and Explorer
  make under a default name, then rename. Trade-off: a folder that holds anything cannot be renamed or
  moved (403, with `cns run studio -- mv -- 'FROM' 'TO'` on stderr).
- **B. No new call in v1.** MOVE is 403 with that line. Trade-off: nothing new on the wire, but every
  rename fails, New Folder keeps its default name, and saves that rename fail (Office, JetBrains, Emacs,
  TextEdit); editors that write in place (VS Code, Sublime Text, nano, vim) work.
- **C. `moveFile` for any folder.** As A, and a folder moves whole, as `mv` does. Trade-off: project
  folders rename, but the move carries files this user may not write (git's read-only objects, another
  user's file), and the peer can then make the folder again with its own files under those names,
  which ADR 0013 keeps from a files-only peer. Checking each entry first would refuse most projects:
  git's objects are read-only and `node_modules/.bin` holds links.

## Can a paired device reach more than before?

- The mount: no; it makes only calls `files` has, under the same checks. Without `files` (`shell` alone,
  ports, `proxy`, a mesh member or bot without it, the gateway): nothing, under any option.
- A, with removeFile: nothing new, as each move could be made by copying (readFile, a partial copy,
  renameFile) and removing, slower and not at once. Without removeFile (sync's B), A can make a name
  absent by moving it elsewhere under the root, as sync's C trash would. C: also a folder this user
  owns with files it may not write, as above. B: nothing. Honestly, `files` already replaces every file
  this user may write, `~/.bashrc` and LaunchAgents included, so it is close to `shell` (ADR 0017): a
  stolen laptop does all this with `cns cp` today, and the mount adds only a port there, behind the
  password. `cns peer remove laptop --everywhere` ends its links, and the laptop's mount exits 3.

## End to end, option A

    laptop$ cns mount studio:~/projects
    Drive:    http://127.0.0.1:4918/  (user: cns, password: Qm3v_8XkTz0rPLa7hWc2dA)
    macOS:    Finder > Go > Connect to Server, then the drive's URL
    Windows:  net use * http://127.0.0.1:4918/ /user:cns *
    Linux:    dav://127.0.0.1:4918/ in GNOME Files, webdav://127.0.0.1:4918/ in Dolphin
    cns: serving studio:/home/me/projects via the relay (Ctrl-C stops)

**Complexity: M**, about 850 lines of code and 900 of tests: `src/webdav.ts` (methods, XML, Digest,
ranges, preconditions, locks, over a store interface; ~380), `src/mount.ts` (the store over files
calls: names, link checks, cache, saves, the `._` overlay; ~250), `commands/mount.ts` (~160),
`moveFile` in `files.ts`, `shell.ts`, `granted-shell.ts`, `audit.ts` (~60). `src/mount-e2e.test.ts`
drives real daemons with `fetch` and `curl --digest`: list, ranged read, write, safe save, rename,
delete, mkdir, refusal after revoke, a dropped link, an older device; Finder, Explorer, GNOME Files
and Dolphin by hand. Also CLI, completion, README, `skills/cns-remote`. B is ~60 lines less, C ~10.

## As built

- **Deletes wait on ADR 0017.** No `removeFile` was added: DELETE is sync's B, 403 with the `cns
  run` that deletes on stderr. Finder's `._` and `.DS_Store` files, which live in memory, are
  deleted. Once ADR 0017 decides, `remove()` in `src/mount.ts` calls `removeFile(root, relative)`
  on a device that lists it, as `move()` calls `moveFile`.
- **The hints are pasted into a shell here**, which strips one level of quotes, and `cns run` joins
  its words with spaces: so the device's command is one word for this device's shell, and each
  path in it a word for the device's, quoted only where a character needs it: `cns run studio --
  'rm -r -- '\''/home/me/My Folder'\'''`. The line is quoted for the shell `SHELL` or `MSYSTEM`
  names, or PowerShell on Windows when neither does: PowerShell on Windows unless `MSYSTEM` is set
  or `SHELL` names a POSIX shell (Git Bash, MSYS2, Cygwin), bash or zsh elsewhere, so another shell
  started inside that one may need the line quoted its own way. fish, where `SHELL` names it, quotes
  as bash does but reads `\'` and `\\` inside single quotes, so it gets no line that holds a
  backslash. On a Windows device the commands are `Remove-Item -LiteralPath
  PATH [-Recurse]` and `[System.IO.Directory]::Move('FROM', 'TO')`, which reads no wildcards and
  whose arguments are always quoted, as .NET strings. No line is printed for a name with control
  or format characters, which stderr would not show as they are, nor, for PowerShell here, for one
  with `"`, which Windows PowerShell 5.1 passes to a program unescaped; stderr then says to do it
  on the device.
- **Reads.** GET, HEAD and COPY stat the file afresh, never from the 2 s cache. A read is cut off
  (the stream errors, never a short end) when a part's `size` differs from the one its headers
  gave, and the last of several parts goes only once a fresh `stat` finds the same size and time;
  a first part already changed is 503 with `Retry-After: 1`.
- **Finder's files** stay in memory only for Finder's own requests (a `User-Agent` of `WebDAVFS` or
  `WebDAVLib`); any other client reads and writes the device's `._` and `.DS_Store` files as files.
- **Case.** A folder on any device may take two cases of a name for one: a Mac's and Windows' as a
  rule, and on Linux WSL's `/mnt/c`, ext4 casefold folders and FAT, exFAT or NTFS drives. So on
  every device partial copies are hidden in any case, saves to names that differ only in case take
  turns, as they share one partial copy, and a change drops what was kept for its name in any case.
  Stats and listings are kept by the exact name, as a volume may also tell cases apart and hold a
  folder `docs` beside a link `Docs`. Finder's names are found in any case on a Mac's or Windows'
  device. A save whose partial copy or folder another program takes meanwhile is 409, to save
  again, never 404.
- **moveFile** takes `/`-separated names relative to root, each checked on the device as the
  mount checks names (`partOfPath`), so a peer's call cannot climb out with `..` or a drive letter.
  Its refusals start with their code (`ENOTEMPTY:`, `EXDEV:`), which the mount maps to 403 and 412.
  An empty folder moves only when it is this user's and its owner may write it, so another user's
  empty folder in a shared folder is not renamed and made again; on Windows, whose `stat` names no
  owner, the folder's ACL decides, as for any rename there. It also refuses a `to` that is another
  hard link of `from`; a rename to another case of its own name, on a file system that takes the
  two for one, is let through.
- **Authentication.** The challenge offers Digest alone: Bun joins two `WWW-Authenticate` headers
  into one, which RFC 7235 allows and some clients misread; Basic sent unasked (`curl -u`) is still
  taken. A nonce is good for 10 minutes and answers any number of requests; `nc` and `cnonce` are
  not tracked. Taking each once was tried and left out: no client was tried against it by hand,
  one that sends a header again (a streamed PUT, say) may not recover from `stale=TRUE`, and a
  header seen on loopback, which is what it would stop being sent again, is seen only by an
  administrator. A request whose `Sec-Fetch-Site` is other than `none` or `same-origin` is 403, as
  one with an `Origin` is. LOCK, PROPPATCH and MKCOL bodies over 64 KiB are 413. Sizes and times
  from the device that are not numbers in range are 502, never put in XML.
- **A device removed here** (`cns peer remove studio`), or another saved under its name, is looked
  for at most once a second, once a request is authenticated: the mount exits 3 even while its own
  link stays up.
- **Small things.** The status line reads `(Ctrl-C stops; eject the drive first)`; a lost link says
  `the link to studio was lost; reconnecting`, then `reconnected to studio via ...`. The mount never
  wakes a sleeping device, as forward's first link may. GET of a folder is 200 with no body. MOVE or
  COPY onto a folder is 412 with `Overwrite: F`, as RFC 4918 says, and 403 with `T`. A case-only
  MOVE over another file, on a device that tells cases apart, replaces it only with `Overwrite: T`
  (204).
- **Not done here:** Finder, Explorer, GNOME Files and Dolphin by hand. Tests drive real daemons with
  `fetch` and `curl --digest`, through the mount's own link and the daemon's (`src/mount-e2e.test.ts`).

## Later: one drive for every device

`cns mount --all`, or several devices (`studio nas`, `studio,nas`, `studio:~/projects nas`), serves
one drive with a folder per device, by its name here, each its home or the PATH named. The owner
asked for many devices to feel like one (2026-12-06).

- **Each folder is the drive above**, `mountStore` over that device's own link (`linkFolder` in
  `commands/mount.ts`, the loop a single mount runs too), with every check it has. No new call or
  grant. `devicesStore` in `src/mount.ts` only routes the first name to a device.
- **Which devices.** With `--all`, each paired device whose record here grants `files`, but the
  gateway, as `cns find` picks them; a named device is asked whatever its record says. The set is
  read again at most once a second, once a request is let in: a device paired or granting `files`
  since joins, one removed here, or saved under its name for another key, leaves. That set alone
  decides: a device's folder never stops by itself, so one removed while its link was down and
  saved again as it was before a request came is asked again, and comes back.
- **A device without a link is left out** of the top level, rather than shown as an empty folder,
  which would look like a device with nothing in it and take saves that fail. Its failure is said
  once (each new refusal once), and it is asked again with forward's backoff, 15 s at most. Inside
  its folder a refusal is 403 at once; a device not reached yet is 503 at once; one whose link was
  lost waits up to 10 s, as a single mount does. A refusal does not end the mount: it ends only on
  a signal, and at start for a name not paired, no device to serve or a port in use. A device on
  an older cns is not left out: every release has the calls a listing and a read need, so it is
  served as a single mount serves it, saves in place and no renames, each said once with `cns
  upgrade`.
- **Nothing waits on another device.** Requests are served 8 at a time per top-level folder, not 8
  in all, so a device that hangs or is being reached again holds up only its own folder. The top
  level is listed from the links' state alone, never asked of a device. Its time and ETag are
  those of the last change to the folders it lists, so Finder asks again for a window it keeps
  open.
- **The top level is read-only** (403): no PUT, MKCOL, DELETE, MOVE or LOCK that makes a file
  there, and no device's folder renamed or deleted. Finder's `.DS_Store` there is refused too.
- **A move between two devices is 502**, RFC 4918's answer for a move to another server, so nothing
  is ever half moved: without a delete call (ADR 0017) a move would be a copy that leaves the
  source. The refusal has the `cns run` line that deletes the source, as a refused DELETE has. A
  COPY between devices is made: read from one, saved whole on the other through its partial copy,
  as any COPY.
- **Not done here:** Finder, Explorer, GNOME Files and Dolphin by hand. macOS apps that save
  through a `.TemporaryItems` folder at the volume's root cannot make one there. A device named as
  a Windows device name (`con`, `nul`, `aux`) is listed but Explorer cannot open its folder.

## Known limits

- A Depth 1 listing is a `stat` per entry: about 8 s for 10,000 entries at 50 ms; `readdir` stops at
  10,000 without saying so, and a folder that lists that many says so once.
- A file that grows while it is read, such as a log being written, cannot be read through the
  mount: each read is cut off, or 503, as the file is not the one its headers described. `cns cp`
  copies it as it is.
- The lines printed for what the drive refuses are for bash, zsh or PowerShell here. fish reads
  `\'` and `\\` inside single quotes: where `SHELL` names it, a line with a backslash (any path on
  a Windows device) is not printed, and one pasted into fish from another shell may not do what
  it says.
- Locks are not enforced; permission bits are neither shown nor changed; no free-space figure. Office
  may fail to save to WebDAV at 127.0.0.1 (Cryptomator adds a hosts alias for it; cns edits no system
  file), and WebClient may leave a later Windows.

## Alternatives considered

- **FUSE, WinFsp, a File Provider:** a driver per platform. **SMB or NFS on loopback:** the system
  holds 445; NFS wants root. **HTTPS, for Basic on Windows:** a new root to trust. **A secret path:** it
  lands in logs. **A folder rename as many file moves:** a drop halfway splits the folder in two.
