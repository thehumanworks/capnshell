# ADR 0035: One queued job for several devices

- Status: accepted
- Date: 2026-12-10

## Context

ADR 0012 queues a command for one device. To run an update or a nightly job on several machines
that are asleep or away, a user had to queue it once per device, and `cns run studio,nas
--when-online` was refused. `cns queue` then showed unrelated lines, and cancelling meant one
`cns queue cancel` per device.

## Decision

- **What a job is.** `cns run DEVICE,DEVICE` or `--all`, with `--when-online` or `--at`, queues
  the command once for each device, each an ordinary queued command with its own ID, its own file
  and its device's key, exactly as ADR 0012 queues one. Each entry also holds the job's ID. The
  job is nothing more: it only groups entries on this device. Each entry still runs by this
  device's daemon, over that device's standing link, under that device's grants as they are then.
  No grant, no call between devices and nothing a device accepts changed.
- **The ID rule.** A command's ID is 8 hex digits. A job's is `j` and 7 hex digits, the same
  length and as easy to type, and never a command's ID, as `j` is not a hex digit. So an ID names
  one command or one job, and `cns queue ID` and `cns queue cancel ID` tell which by its shape.
- **All or nothing.** The CLI resolves every name first, so a name not paired here queues nothing.
  The daemon then checks that it has every key paired, that no key is named twice and that the
  queue has room for all of them (`MAX_QUEUED` counts the waiting and running ones), and writes
  the files; if one cannot be written, it removes those it wrote. Only then do the entries join
  the queue. Each error says why and what to run: that nothing was queued, or, when a file written
  could not be removed either, that those commands of the job stay queued, are listed by `cns queue
  JOB` and run unless `cns queue cancel JOB` cancels them. A daemon that stops between two writes
  loads, at its next start, the commands written so far, as part of the job, and they run unless
  cancelled; so after a failed or interrupted `cns run`, look at `cns queue` before queueing the
  job again.
- **What shows.** `cns run` prints the job's ID alone on stdout, as a single queued run prints its
  ID, and a line per device on stderr. `cns queue` adds a JOB column when a job is listed, so the
  table is unchanged without one. `cns queue JOB` prints the command, then one line per device with
  how its command ended (`outcome()`); `cns queue ID` shows one command with its output, and its
  job.
- **Cancel.** `cns queue cancel JOB` does for each entry that has not ended what `cns queue cancel
  ID` does (a waiting one is cancelled, a running one ended on its device), leaves finished ones
  as they are, and prints a line per device. When nothing was left to cancel it says so and exits 1,
  as cancelling one finished command does.
- **The control interface.** Two calls are added between the CLI and this device's own daemon:
  `queueAddJob`, which takes every key at once so that the daemon can queue all or none, and
  `queueCancelJob`. `queueList` also takes a job's ID. `queueAdd`'s request stays a strict object,
  so an older daemon never gets a field it would refuse with an unclear error. A daemon that runs
  a cns from before jobs answers the new calls with "is not a function", which the CLI turns into
  "restart it with `cns daemon restart`".
- **Files.** The job's ID is an optional field of an entry's file, so files written before jobs
  load as commands queued alone. A file a job wrote loads in an older daemon too: its schema drops
  fields it does not know, so the entry runs as a command queued alone, and the job's ID is lost
  from its file the next time that daemon saves it (when it runs or is cancelled). An older daemon
  then lists the entries one by one and does not know the job's ID. An older CLI with a newer
  daemon shows one entry for `cns queue JOB`, as its own `queueList` reads only the first.

## Not done

No retry and no options of its own. A job does not wait for all its devices: each entry runs
when its own device is online and its time has come, and ends on its own.
