# ADR 0032: Brokering a key to a command on another device

- Status: accepted
- Date: 2026-12-06

## Context

`cns run DEVICE --secret NAME` (ADR 0007) and references in `--env` give a command on another
device the secret's value as a variable. That device, the program and whatever it starts can read
it, and so can whoever runs that device. For an agent on a sandbox, a CI runner or a borrowed
machine this is the wrong trade: the program needs to call one API, and the key lets anyone who
reads it call every endpoint of that API, from anywhere, for as long as the key lives. Concealing
(ADR 0027) keeps a value out of what the command prints, not out of the command's hands.

Issue #183 asked for the program to get a placeholder and a local URL instead, and for the device
that owns the key to add it to each request and call the API. The rules this must keep are written
in `specs/broker.qnt` (ADR 0026) and checked there: the key is never among what the sandbox side
has seen (`keyStaysHome`) and is only ever sent to the route's host (`onlyRouteHost`); every
forwarded request has an allowed method and a canonical path under an allowed prefix, compared
segment by segment (`scoped`), arrived on the run's channel with the run's placeholder (`runOnly`),
was sent by a process inside the run (`senderInRun`), and none is forwarded after the run ended
(`deadAfterRun`). The model found four rules the first design lacked; each is a point below.

## Decision

- **The flag.** `cns run DEVICE --broker 'NAME=https://HOST/BASE,bearer=cns://MESH/SECRET[,prefix=/PATH...][,method=GET|POST...]' -- COMMAND`,
  given once per route, at most 8. `NAME` is lower-case letters, digits and `_`. `prefix=` may be
  repeated (default: everything below `BASE`); `method=` takes `|`-separated methods among GET,
  HEAD, POST, PUT, PATCH and DELETE (default: all six). The URL is `https`, or `http` to
  `127.0.0.1` or `[::1]` for tests, with no user, password, query or fragment. Routes are read
  where `cns run` runs; one with an error starts nothing. `--broker` runs one command on one
  device, so it does not go with several devices, `--all`, `--when-online` or `--at`.
- **What the command gets.** For each route, the variable named after the secret
  (`OPENAI_API_KEY`) holds a placeholder, `cns_ph_` and 32 random letters and digits, made for this
  run; and `NAME_BASE_URL` (`OPENAI_BASE_URL`) holds `http://127.0.0.1:PORT/NAME`, a listener the
  device opens for the run. Two routes on one secret share its placeholder; a variable that two
  secrets, or `--broker` and `--secret`/`--env`, would set stops the run before it starts.
- **The keys stay home.** "Home" is the device that runs `cns run`. It finds each route's secret
  before it connects, as for `--env` (a reference that does not resolve exits 2 and starts
  nothing), and opens it with `openFound` for the purpose `broker` only once a request passed
  every check, wiping the bytes once the request is built. A key under 4 bytes, the shortest the
  conceal filter looks for, or with characters a header cannot carry (anything but visible ASCII)
  is never sent.
- **The run's own link.** `cns run` passes the device, with the command, an object through which
  the device's listener hands each request to home: a Cap'n Web reference that lives on that
  run's link alone. Home tags what arrives through it with the run's channel, and refuses anything
  else (`runOnly`). There is no port, path or token on home that another run or device could reach.
- **Only the run's processes reach the listener (design rule 1).** Any local process can connect
  to a loopback port, and the placeholder is in the command's environment, which `ps` and /proc
  can show. So the listener asks the system which process holds the client end of each
  connection, once per connection, and lets it in only when that process is the run's command or
  descends from it. Where the system cannot say, the answer is no (fail closed), with the reason in
  a 403. `src/loopback-sender.ts`:
  - **macOS:** `/bin/ps -A -o pid=,ppid=` gives every process and its parent, from which the
    run's tree is found; `/usr/sbin/lsof -nP -a -p TREE -iTCP@127.0.0.1:CLIENT -Fn` then says
    whether one of those processes holds `127.0.0.1:CLIENT->127.0.0.1:PORT`.
  - **Linux:** `/proc/net/tcp` gives the inode of the socket for that pair of ports,
    `/proc/PID/stat` the parent of each process, and a link `socket:[INODE]` in `/proc/PID/fd`
    of a process in the tree is the holder.
  - **Other systems, Windows among them:** not supported. `cns run` refuses before anything
    starts: "--broker needs a device on macOS or Linux, and pc runs Windows, so nothing was
    started there." The device itself also refuses to open the listener.
  Both read the system's tables as the device's user, so a process of another user counts as
  outside the run.
- **Home checks every request** with `src/broker.ts`, rules with no I/O that mirror the spec's
  `brokerAdmits`, in its order: the run is alive; the request came on the run's channel; the
  target is a path of visible ASCII with no fragment (400 otherwise); its first segment names one
  of the run's routes (404); exactly one `Authorization: Bearer` carries this run's placeholder,
  compared in constant time (403); the method is the route's; every segment is canonical, so no
  empty segment (`//`), no `.` or `..`, no encoded `.`, `/`, `\`, `%` or NUL, no `;` and nothing
  outside the characters a path segment may hold; and the path is under a prefix, compared segment
  by segment, so `/chat` does not admit `/chatty`. A refusal is 403, with the reason, and nothing
  goes upstream. A GET or HEAD with a body is refused with 400.
- **The request upstream is built from the checked fields.** The URL is the route's scheme, host
  and port, the route's `BASE`, the checked path and the query as written (checked as visible
  ASCII). The headers are `Authorization: Bearer KEY`, `Accept-Encoding: identity` and, of what
  the program sent, only an allowlist of ordinary ones: `Accept`, `Accept-Language`,
  `Cache-Control`, `Content-Language`, `Content-Type`, `Idempotency-Key`, `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`,
  `Prefer`, `User-Agent`, `X-Request-Id`, and the version and beta headers of the OpenAI,
  Anthropic and GitHub APIs. `Host` is the route's, so the connection, the TLS name and `Host`
  name the same host. The body is passed as it came, never rewritten, up to 32 MiB.
- **The key goes in `Authorization` alone (design rule 2).** A placeholder in the body, the query
  or another header stays the placeholder. Replaced there, a program could ask a model API to
  answer with that text reversed or encoded, which no filter finds.
- **Redirects are not followed.** The broker calls with `redirect: "manual"`; a 3xx other than 304
  is answered 502, "the API answered with a redirect (302), which the broker does not follow.",
  with none of the API's headers, so the key never goes to the `Location` host (`onlyRouteHost`).
- **Compressed replies are refused (design rule 3).** The broker asks for `identity` and reads the
  body undecoded; a reply with any other `Content-Encoding` is answered 502, as the key cannot be
  found in compressed bytes.
- **The key is masked in the reply (design rule 4).** The reply's status passes; its headers lose
  those that frame the connection, and the key, its URL-encoded and base64 forms, and their
  lower-case spelling (fetch writes header names in lower case) become `<concealed by cns>` in
  every value; a header whose name holds the key is dropped. The body passes through the
  streaming filter of ADR 0027, which holds back only what could be the start of the key, so a
  key cut across two chunks is still found and server-sent events reach the program as they come.
- **It ends with the run (`deadAfterRun`).** When the command ends, the device closes the listener
  and its connections, and home, once `cns run` learns the run ended, refuses what still arrives
  and aborts calls under way. The run's end is the moment home learns it.
- **Older devices.** A device lists `broker` among its features from 2.40.0 on; to one that does
  not, `cns run` says "box runs cns 2.39.0, from before --broker, so nothing was started there.
  Update cns on box to 2.40.0 or later." before it sends the command. A device that still got the
  option would refuse it, as its option schema is strict.

## Consequences

- An agent on a sandbox calls the API it needs with a key it never holds. What it can do with the
  placeholder is bounded by the routes, ends with the run and works only from the run's
  processes; the key itself never crosses the link.
- Home must stay up for the whole run, as it answers every request: `cns run` lasts as long as the
  command, and a lost link ends the broker with it.
- Each connection costs a look at the system's tables: on macOS, running `ps` and `lsof`; on
  Linux, reading /proc. A connection kept alive is checked once.
- Limits the design cannot remove, written in the spec and the README:
  - A process that can read or drive the program's memory (the same user with ptrace, code
    injected into the run) is the program, as far as the check can tell.
  - The filter finds the key's bytes and the forms it lists. An API that escapes the key on its own
    (JSON `\/`, its own URL encoding) is not caught; keys of letters, digits, `-` and `_` are safe
    from that.
  - A prefix that covers an endpoint handing out another credential (a session token, a key
    exchange) gives the program a credential the broker no longer controls. The prefix list is the
    only defence: keep it narrow.
  - The program still chooses the body and the query, and so what the API does within the route.
- Only bearer keys in `Authorization`. APIs that take the key in another header
  (`x-api-key`, as Anthropic's does) or in the query are not covered by this change.

## Alternatives considered

- **`--secret` as it is.** The value then sits on the device, readable by the program and anyone
  who runs that device, for any endpoint and any time.
- **Replace the placeholder wherever it appears.** Easier for programs that put a key in the body
  or the query, but the model shows the key then leaves through the API's own answer, reversed or
  encoded (design rule 2).
- **An HTTPS proxy on the device (`HTTPS_PROXY`) that adds the key.** It would need a certificate
  authority the program trusts, so that the proxy can read the request, which is a much larger
  thing to install and to get wrong than a base URL, which most API clients take.
- **A Unix socket in place of a loopback port.** The system then says which process connected, but
  most API clients take an `http` base URL and nothing else.
- **A secret in the URL instead of the process check.** The URL is in the same environment as the
  placeholder, so any process that can read one can read the other: `senderInRun` fails as it does
  without design rule 1.
- **Follow redirects to the same host.** No rule needs it, and every followed redirect is a request
  the checks did not see. The 502 tells the program what happened.
- **Pass the 3xx back with `Location`.** The spec allows it, as long as it is not followed and its
  headers are masked. The broker answers 502 instead, so a program never learns a URL to try
  without the broker.
