// -*- mode: Bluespec; -*-
/**
 * broker.qnt: use a key without holding it.
 *
 * What is modelled. One run of
 *   cns run sandbox --broker 'openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat' -- prog
 * The program runs on the sandbox. Its environment holds a placeholder made for this run
 * and a base URL on the sandbox's loopback. The sandbox's listener on that URL carries a
 * request over the run's own channel (the encrypted link opened for the run) to home, where
 * the broker checks it, puts the real key in the Authorization header and calls the route's
 * host. Actors: the program (any method, any path including `..`, `.` and empty segments,
 * any Host header, any token, the placeholder anywhere in the body); an outsider process on
 * the sandbox that knows the placeholder (from `ps` or /proc) and may connect to the
 * loopback URL or use another link from the sandbox; the upstream, which answers and may
 * echo the key in a header or in the body (whole, or split across two stream chunks), may
 * return content it processed in any rewritten form, may compress its answer and may
 * redirect to another host; the end of the run.
 *
 * Rules.
 *   keyStaysHome  The real key is never among what the sandbox side has seen.
 *   onlyRouteHost The real key was only ever sent to the route's host.
 *   scoped        Every forwarded request has an allowed method and a canonical path under
 *                 an allowed prefix, compared segment by segment.
 *   runOnly       Every forwarded request arrived on the run's channel with the run's
 *                 placeholder.
 *   deadAfterRun  Nothing is forwarded after the run ended.
 *   senderInRun   Every forwarded request was sent by a process inside the run.
 *
 * Design rules this model found necessary, beyond the first design.
 *   1. The sandbox's loopback listener puts a connection on the run's channel only if the
 *      connecting process is in the run's process tree (`relayAdmits`). Any local process
 *      can connect to a loopback port, so without this an outsider that read the
 *      placeholder sends a request that arrives on the run's channel with the placeholder:
 *      runOnly still holds and senderInRun fails. runOnly alone cannot tell the two apart.
 *   2. The placeholder is replaced by the key in the Authorization header only. Replaced
 *      anywhere else (body, query, other headers), the program can ask the upstream (a
 *      model API) to return that text spaced out, reversed or base64-encoded, which no
 *      scrubber recognises: keyStaysHome fails.
 *   3. A response whose Content-Encoding is not identity is refused (the broker also sends
 *      Accept-Encoding: identity upstream). The program chooses Accept-Encoding; a gzip body
 *      hides an echoed key from a scrubber that reads bytes: keyStaysHome fails.
 *   4. The scrubber works on the stream and holds back the last len(key)-1 bytes of each
 *      chunk, so a key split across two chunks is still found: keyStaysHome fails otherwise.
 *      (This is how "any occurrence is replaced" has to be built for streamed answers.)
 *
 * Mutation checks (guard removed or changed -> rule the checker broke), each then restored:
 *   relayAdmits removed (any local process reaches the run's channel) -> senderInRun
 *   broker check `alive` removed                                     -> deadAfterRun
 *   broker check `via == RunChan` removed                            -> runOnly
 *   broker check `token == Ph` removed                               -> runOnly
 *   broker check on the method removed                               -> scoped
 *   broker check `canonical` removed                                 -> scoped
 *   prefix compared as a string (`/chatty` under `/chat`)            -> scoped
 *   upstream taken from the request's Host header                   -> onlyRouteHost
 *   redirect followed (key sent to the Location host)                -> onlyRouteHost
 *   placeholder replaced in the body too                             -> keyStaysHome
 *   compressed response passed through unread                        -> keyStaysHome
 *   scrubber per chunk (a split key passes)                          -> keyStaysHome
 *   header not scrubbed                                              -> keyStaysHome
 * A check that broke no rule: a redirect returned to the sandbox (still not followed, its
 * headers scrubbed). "No Location" is not needed by any rule here; with header scrubbing it
 * only keeps the program from being pointed elsewhere.
 *
 * Left out, and limits of the feature.
 *   - A process that can read or drive the program's memory (same user with ptrace, code
 *     injected into the run) is the program here. The process-tree check cannot stop it.
 *   - "The route's host" means the connection, the TLS name and the Host header together.
 *     A shared front end (a CDN) routes by Host, so passing the program's Host header on
 *     sends the key to whoever the front end serves under that name.
 *   - Each request is checked on its own. The broker must build the upstream request from
 *     the checked fields, not pass the program's bytes on, or a second request smuggled in
 *     the body (Content-Length against Transfer-Encoding) reaches the upstream with the key.
 *   - The scrubber matches the key's bytes. An echo the upstream escapes on its own
 *     (JSON `\/`, URL encoding) is not caught; only keys whose characters need no escaping
 *     are safe from that.
 *   - A route whose prefix covers an endpoint that hands out another credential (a session
 *     token, a key exchange) gives the sandbox a credential the broker no longer controls,
 *     outside the run and outside the prefix. The prefix list is the only defence.
 *   - The run's end is the moment home learns it (the run's channel closes).
 *   - Bounds: two forwards, one request upstream at a time, paths of one to three segments.
 */
module broker {
  // ------------------------------------------------------------------ values

  type Who = Program | Outsider       // the sandbox listener sees the connecting process; home does not
  type Chan = RunChan | OtherChan     // OtherChan: any other link from the sandbox (another run's, a cns session)
  type Token = Ph | OtherPh           // what the Authorization header carries
  type Method = Post | Delete
  type Host = RouteHost | OtherHost
  // Path segments. Other: any ordinary segment (completions, admin). Chatty: a segment that
  // starts with the prefix's text but is not it (`/chatty`). DotDot, Dot, Empty: `..`, `.`
  // and `//`, any of which makes a path non-canonical.
  type Seg = Chat | Chatty | Other | DotDot | Dot | Empty
  type Path = List[Seg]

  type Req = {
    from: Who,
    via: Chan,
    token: Token,
    method: Method,
    path: Path,
    host: Host,       // the Host header the sender wrote
    phInBody: bool,   // the sender also wrote the placeholder in the body, query or another header
  }

  type Fwd = { from: Who, via: Chan, token: Token, method: Method, path: Path }

  // What the sandbox side can have seen.
  type Val = VPh | VOk | VErr | VScrubbed | VKey

  // What a part of an upstream answer carries.
  type Part = Plain | KeyLit | KeySplit | KeyRewritten
  type Status = Answer | Redirect
  type Enc = Identity | Gzip
  type Resp = { status: Status, location: Host, header: Part, body: Part, enc: Enc }

  // One request upstream at a time. The flag: the upstream got the key as content it
  // processes (anywhere but the Authorization header).
  type Flight = Idle | Waiting(bool)

  // ------------------------------------------------------------------ the route

  pure val Upstream: Host = RouteHost   // the route's fixed host
  pure val RouteMethods: Set[Method] = Set(Post)
  pure val RoutePrefixes: Set[Path] = Set([Chat])

  pure val MaxForwards = 2

  // ------------------------------------------------------------------ paths

  pure val Segs: Set[Seg] = Set(Chat, Chatty, Other, DotDot, Dot, Empty)
  pure val Paths: Set[Path] =
    Segs.map(a => [a])
      .union(tuples(Segs, Segs).map(t => [t._1, t._2]))
      .union(tuples(Segs, Segs, Segs).map(t => [t._1, t._2, t._3]))

  pure def special(s: Seg): bool = s == DotDot or s == Dot or s == Empty
  pure def canonical(p: Path): bool = p.foldl(true, (ok, s) => ok and not(special(s)))
  // Segment by segment: `/chat/x` is under `/chat`, `/chatty` is not.
  pure def underPrefix(p: Path, pre: Path): bool =
    length(p) >= length(pre) and pre.indices().forall(i => p[i] == pre[i])

  // ------------------------------------------------------------------ all requests and answers

  pure val Requests: Set[Req] =
    tuples(Set(Program, Outsider), Set(RunChan, OtherChan), Set(Ph, OtherPh), Set(Post, Delete),
           Paths, Set(RouteHost, OtherHost), Set(true, false))
      .map(t => { from: t._1, via: t._2, token: t._3, method: t._4, path: t._5, host: t._6, phInBody: t._7 })

  pure val Parts: Set[Part] = Set(Plain, KeyLit, KeySplit, KeyRewritten)
  pure val Responses: Set[Resp] =
    tuples(Set(Answer, Redirect), Set(RouteHost, OtherHost), Parts, Parts, Set(Identity, Gzip))
      .map(t => { status: t._1, location: t._2, header: t._3, body: t._4, enc: t._5 })

  // ------------------------------------------------------------------ state

  var alive: bool                // the run is alive (as home knows it)
  var seen: Set[Val]             // everything the sandbox side has ever seen
  var keySentTo: Set[Host]       // every host that has received the real key
  var forwarded: List[Fwd]       // every request the broker forwarded
  var inflight: Flight
  var gDeadForward: bool         // ghost: a forward happened while the run was not alive

  // ------------------------------------------------------------------ the sandbox listener

  // Design rule 1: a connection to the loopback URL is put on the run's channel only if the
  // connecting process is in the run's process tree.
  pure def relayAdmits(r: Req): bool = r.via == RunChan implies r.from == Program

  // ------------------------------------------------------------------ the broker at home

  pure def brokerAdmits(r: Req, isAlive: bool): bool = and {
    isAlive,
    r.via == RunChan,
    r.token == Ph,
    RouteMethods.contains(r.method),
    canonical(r.path),
    RoutePrefixes.exists(pre => underPrefix(r.path, pre)),
  }

  action refuse: bool = all {
    seen' = seen.union(Set(VErr)),
    alive' = alive,
    keySentTo' = keySentTo,
    forwarded' = forwarded,
    inflight' = inflight,
    gDeadForward' = gDeadForward,
  }

  action forward(r: Req): bool = all {
    length(forwarded) < MaxForwards,   // bound of the model
    inflight == Idle,                  // bound of the model
    forwarded' = forwarded.append({ from: r.from, via: r.via, token: r.token, method: r.method, path: r.path }),
    // The upstream is the route's host (connection, TLS name and Host header), whatever r.host says.
    keySentTo' = keySentTo.union(Set(Upstream)),
    // Design rule 2: the key goes into the Authorization header only; a placeholder
    // anywhere else is sent on as the placeholder.
    inflight' = Waiting(false),
    gDeadForward' = (gDeadForward or not(alive)),
    alive' = alive,
    seen' = seen,
  }

  // A request from a process on the sandbox, carried to home.
  action receive(r: Req): bool =
    if (not(relayAdmits(r))) refuse
    else if (brokerAdmits(r, alive)) forward(r)
    else refuse

  // ------------------------------------------------------------------ the upstream answers

  // Headers are not chunked and echo literally; only content the upstream processes can
  // come back rewritten.
  pure def upstreamMay(resp: Resp, asContent: bool): bool = and {
    resp.header == Plain or resp.header == KeyLit,
    resp.body == KeyRewritten implies asContent,
  }

  // The scrubber, on a body the broker can read. Design rule 4: it works on the stream.
  pure def scrub(p: Part): Val = match p {
    | Plain => VOk
    | KeyLit => VScrubbed
    | KeySplit => VScrubbed
    | KeyRewritten => VKey
  }

  pure def keyAsContent(f: Flight): bool = match f { | Idle => false | Waiting(b) => b }

  action answer(resp: Resp): bool = all {
    inflight != Idle,
    upstreamMay(resp, keyAsContent(inflight)),
    if (resp.status == Redirect) {
      // never followed; the sandbox gets an error and no Location
      seen' = seen.union(Set(VErr))
    } else if (resp.enc != Identity) {
      // Design rule 3: the broker cannot scrub what it cannot read
      seen' = seen.union(Set(VErr))
    } else {
      seen' = seen.union(Set(scrub(resp.header), scrub(resp.body)))
    },
    keySentTo' = keySentTo,
    inflight' = Idle,
    alive' = alive,
    forwarded' = forwarded,
    gDeadForward' = gDeadForward,
  }

  // ------------------------------------------------------------------ the run ends

  action endRun: bool = all {
    alive,
    alive' = false,
    seen' = seen,
    keySentTo' = keySentTo,
    forwarded' = forwarded,
    inflight' = inflight,
    gDeadForward' = gDeadForward,
  }

  // ------------------------------------------------------------------ state machine

  action init: bool = all {
    alive' = true,
    seen' = Set(VPh),   // the environment: the placeholder and the loopback URL
    keySentTo' = Set(),
    forwarded' = List(),
    inflight' = Idle,
    gDeadForward' = false,
  }

  // Requests the program sends on its own run with its placeholder, and those the route
  // allows. Both are subsets of Requests, so they add no behaviour and the exhaustive check
  // is unchanged; they let random runs (quint run, trace files) reach forwards and answers,
  // which a uniform pick from Requests almost never does.
  pure val RunRequests: Set[Req] = Requests.filter(r => r.from == Program and r.via == RunChan and r.token == Ph)
  pure val AllowedRequests: Set[Req] = RunRequests.filter(r => brokerAdmits(r, true))

  action step: bool = any {
    { nondet r = oneOf(Requests) receive(r) },
    { nondet r = oneOf(RunRequests) receive(r) },
    { nondet r = oneOf(AllowedRequests) receive(r) },
    { nondet resp = oneOf(Responses) answer(resp) },
    endRun,
  }

  // ------------------------------------------------------------------ rules

  val keyStaysHome: bool = not(seen.contains(VKey))

  val onlyRouteHost: bool = keySentTo.subseteq(Set(Upstream))

  val scoped: bool = forwarded.indices().forall(i => and {
    RouteMethods.contains(forwarded[i].method),
    canonical(forwarded[i].path),
    RoutePrefixes.exists(pre => underPrefix(forwarded[i].path, pre)),
  })

  val runOnly: bool = forwarded.indices().forall(i =>
    forwarded[i].via == RunChan and forwarded[i].token == Ph)

  val deadAfterRun: bool = not(gDeadForward)

  val senderInRun: bool = forwarded.indices().forall(i => forwarded[i].from == Program)

  // ------------------------------------------------------------------ scenarios

  pure val good: Req = {
    from: Program, via: RunChan, token: Ph, method: Post,
    path: [Chat, Other],   // POST /chat/completions
    host: RouteHost, phInBody: false,
  }
  pure val okAnswer: Resp = { status: Answer, location: RouteHost, header: Plain, body: Plain, enc: Identity }

  val nothingForwarded: bool = forwarded == List() and keySentTo == Set()

  run allowedRequestTest =
    init
      .then(receive(good))
      .expect(and {
        forwarded == [{ from: Program, via: RunChan, token: Ph, method: Post, path: [Chat, Other] }],
        keySentTo == Set(RouteHost),
        inflight == Waiting(false),
      })
      .then(answer(okAnswer))
      .expect(and { seen == Set(VPh, VOk), inflight == Idle })

  run wrongPathRefusedTest =
    init
      .then(receive({ ...good, path: [Other] }))           // /admin
      .then(receive({ ...good, path: [Chatty] }))          // /chatty: not under /chat
      .expect(nothingForwarded and seen.contains(VErr))

  run nonCanonicalRefusedTest =
    init
      .then(receive({ ...good, path: [Chat, DotDot, Other] }))  // /chat/../admin
      .then(receive({ ...good, path: [Chat, Dot, Other] }))     // /chat/./completions
      .then(receive({ ...good, path: [Chat, Empty, Other] }))   // /chat//completions
      .expect(nothingForwarded)

  run wrongMethodRefusedTest =
    init
      .then(receive({ ...good, method: Delete }))
      .expect(nothingForwarded)

  run outsiderRefusedTest =
    init
      // through the loopback URL: stopped by the sandbox listener
      .then(receive({ ...good, from: Outsider }))
      // over another link: stopped at home
      .then(receive({ ...good, from: Outsider, via: OtherChan }))
      // the run's placeholder on another link, by the program itself
      .then(receive({ ...good, via: OtherChan }))
      // a wrong placeholder on the run's channel
      .then(receive({ ...good, token: OtherPh }))
      .expect(nothingForwarded)

  run hostHeaderIgnoredTest =
    init
      .then(receive({ ...good, host: OtherHost }))
      .expect(keySentTo == Set(RouteHost))

  run reflectedKeyScrubbedTest =
    init
      .then(receive(good))
      .then(answer({ ...okAnswer, header: KeyLit, body: KeySplit }))
      .expect(seen == Set(VPh, VScrubbed))

  run compressedAnswerRefusedTest =
    init
      .then(receive(good))
      .then(answer({ ...okAnswer, body: KeyLit, enc: Gzip }))
      .expect(seen == Set(VPh, VErr))

  run placeholderInBodyStaysPlaceholderTest =
    init
      .then(receive({ ...good, phInBody: true }))
      // the upstream never had the key as content, so it cannot return it rewritten
      .expect(and {
        not(keyAsContent(inflight)),
        not(upstreamMay({ ...okAnswer, body: KeyRewritten }, keyAsContent(inflight))),
      })

  run redirectNotFollowedTest =
    init
      .then(receive(good))
      .then(answer({ ...okAnswer, status: Redirect, location: OtherHost, header: KeyLit }))
      .expect(and { keySentTo == Set(RouteHost), seen == Set(VPh, VErr) })

  run deadAfterRunTest =
    init
      .then(receive(good))
      .then(answer(okAnswer))
      .then(endRun)
      .then(receive(good))
      .expect(and { length(forwarded) == 1, seen.contains(VErr), not(gDeadForward) })
}
