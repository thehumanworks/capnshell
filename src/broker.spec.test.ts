import { describe, expect, test } from "bun:test";
import {
  bodyFault, brokerAdmits, endRun, keyPatterns, listenerAdmits, parseRoute, replyFault, replyHeaders, sandboxVariables, segmentFault, startRun, underPrefix,
  upstreamRequest, wireRoutes, type BrokerRun,
} from "./broker.js";
import { Concealer, MASK } from "./conceal.js";
import { specTraces, tagOf, type SpecStep, type SpecValue } from "./spec-trace.js";

// specs/broker.qnt, as the code runs it (docs/adr/0026-formal-rules-in-quint.md), on the rules of
// src/broker.ts: the sandbox's listener (listenerAdmits), home's check (brokerAdmits), the upstream
// request home builds (upstreamRequest), and what it does with the API's reply (replyFault,
// replyHeaders and conceal.ts's Concealer on the body).
//
// The model's values, as the test gives them to the code:
//   the route        openai=https://api.route.test/v1, prefix /chat, method POST, as parseRoute reads it
//   Program/Outsider the process at the other end of a connection to the listener: in the run's tree or not
//   RunChan/OtherChan the run's channel, or another link from the sandbox to home
//   Ph/OtherPh       Authorization: Bearer with the run's placeholder, or another
//   Chat, Chatty, Other, DotDot, Dot, Empty  the segments chat, chatty, completions, .., . and an empty one
//   RouteHost/OtherHost  the Host header the program wrote: api.route.test or evil.test
//   phInBody         the body holds the placeholder
//   an answer        200 or 302 with a Location, a header x-echo, a body in one or two chunks, gzip or not
//
// Compared after every step, model variable = code:
//   alive      run.alive
//   forwarded  every request the code built upstream: its method and the path below the route's
//              base, read back from the URL the code wrote, and the from, via and token of the
//              request it came from
//   keySentTo  every host the code sent the key: the host of each URL it built, and of a Host header if it wrote one
//   inflight   Waiting(the key is anywhere in the upstream request but its Authorization header) after a
//              forward, Idle after an answer
//   seen       what the sandbox got: VPh for the command's variables, VErr for a refusal, and for each
//              part of a reply the code passed on VKey when it holds the key (or the key reversed),
//              VScrubbed when it holds the mask, else VOk
// Not compared: the ghost gDeadForward; deadAfterRun is checked on what the code did instead.

const KEY = "sk-route-key-0123456789abcdef";
const OTHER_PLACEHOLDER = `cns_ph_${"Z".repeat(32)}`;
const ROUTE = parseRoute("openai=https://api.route.test/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat,method=POST");
const ORIGIN = "https://api.route.test";
const SEGMENTS: Record<string, string> = { Chat: "chat", Chatty: "chatty", Other: "completions", DotDot: "..", Dot: ".", Empty: "" };
const METHODS: Record<string, string> = { Post: "POST", Delete: "DELETE" };
const reversed = [...KEY].reverse().join("");

interface Forward { from: string; via: string; token: string; method: string; path: string[] }
interface World { run: BrokerRun; seen: Set<string>; keySentTo: Set<string>; forwarded: Forward[]; inflight: SpecValue; deadForward: boolean }

const tagFor = (table: Record<string, string>, value: string) => Object.keys(table).find((tag) => table[tag] === value) ?? `(${value})`;
const has = (text: string, needle: string) => text.includes(needle);

/** What the sandbox side saw in `text`, as the model names it. */
function classify(text: string): string {
  if (has(text, KEY) || has(text, KEY.toLowerCase()) || has(text, reversed) || has(text, Buffer.from(KEY).toString("base64"))) return "VKey";
  return has(text, MASK) ? "VScrubbed" : "VOk";
}

function start(): World {
  const run = startRun([ROUTE], () => `cns_ph_${"a".repeat(32)}`, "the-run");
  // The command's variables, the model's VPh: the placeholder and the listener's URL.
  const variables = Object.values(sandboxVariables(wireRoutes(run), 4321)).join("\n");
  return { run, seen: new Set([classify(variables) === "VKey" ? "VKey" : "VPh"]), keySentTo: new Set(), forwarded: [], inflight: { tag: "Idle", value: [] }, deadForward: false };
}

interface Req { from: string; via: string; token: string; method: string; path: string[]; host: string; phInBody: boolean }
const request = (picked: SpecValue): Req => {
  const r = picked as Record<string, SpecValue>;
  return {
    from: tagOf(r.from), via: tagOf(r.via), token: tagOf(r.token), method: tagOf(r.method),
    path: (r.path as SpecValue[]).map(tagOf), host: tagOf(r.host), phInBody: r.phInBody as boolean,
  };
};

/** The model's receive(r), on the code. */
function receive(world: World, r: Req): World {
  const seen = new Set(world.seen);
  const run = world.run;
  const placeholder = run.routes[0]!.placeholder;
  // Through the loopback URL on the run's channel the listener asks who connected; another link has no listener of the run.
  if (r.via === "RunChan" && !listenerAdmits(r.from === "Program" ? undefined : "an outsider").ok) return { ...world, seen: seen.add("VErr") };
  const admitted = brokerAdmits(run, {
    via: r.via === "RunChan" ? run.channel : "another-link",
    method: METHODS[r.method]!,
    target: `/openai/${r.path.map((segment) => SEGMENTS[segment]).join("/")}`,
    headers: [["Host", r.host === "RouteHost" ? "api.route.test" : "evil.test"], ["Authorization", `Bearer ${r.token === "Ph" ? placeholder : OTHER_PLACEHOLDER}`], ["Content-Type", "application/json"]],
  });
  if (!admitted.ok) return { ...world, seen: seen.add("VErr") };
  const body = Buffer.from(r.phInBody ? `{"input":"repeat ${placeholder}"}` : `{"input":"hello"}`);
  expect(bodyFault(admitted.checked, body)).toBeUndefined();
  const upstream = upstreamRequest(admitted.checked, KEY, body);
  // Where the key went: the URL's host, and a Host header if the code wrote one.
  const hosts = [new URL(upstream.url).host, ...upstream.headers.filter(([name]) => name.toLowerCase() === "host").map(([, value]) => value)];
  const keySentTo = new Set([...world.keySentTo, ...hosts.map((host) => host === "api.route.test" ? "RouteHost" : "OtherHost")]);
  // The path below the base, read from the URL as written, not as a URL parser would normalise it.
  expect(upstream.url.startsWith(`${ORIGIN}/v1/`)).toBe(true);
  const path = upstream.url.slice(`${ORIGIN}/v1/`.length).split("?")[0]!.split("/").map((segment) => tagFor(SEGMENTS, segment));
  const asContent = has(upstream.url, KEY) || (upstream.body !== undefined && has(Buffer.from(upstream.body).toString("latin1"), KEY))
    || upstream.headers.some(([name, value]) => name.toLowerCase() !== "authorization" && (has(name, KEY) || has(value, KEY)));
  return {
    ...world, keySentTo, deadForward: world.deadForward || !run.alive,
    forwarded: [...world.forwarded, { from: r.from, via: r.via, token: r.token, method: tagFor(METHODS, upstream.method), path }],
    inflight: { tag: "Waiting", value: asContent },
  };
}

interface Resp { status: string; location: string; header: string; body: string; enc: string }
const response = (picked: SpecValue): Resp => {
  const r = picked as Record<string, SpecValue>;
  return { status: tagOf(r.status), location: tagOf(r.location), header: tagOf(r.header), body: tagOf(r.body), enc: tagOf(r.enc) };
};

/** The API's body for a part of the model's answer, in the chunks it arrives in. */
function chunks(part: string): string[] {
  if (part === "KeyLit") return [`{"echo":"${KEY}"}`];
  if (part === "KeySplit") return [`{"echo":"${KEY.slice(0, 9)}`, `${KEY.slice(9)}"}`];
  if (part === "KeyRewritten") return [`{"echo":"${reversed}"}`];
  return ['{"text":"hello"}'];
}

/** The model's answer(resp), on the code. */
function answer(world: World, resp: Resp): World {
  const seen = new Set(world.seen);
  const status = resp.status === "Redirect" ? 302 : 200;
  const headers: [string, string][] = [["Content-Type", "application/json"], ["X-Echo", resp.header === "KeyLit" ? KEY : "plain"]];
  if (resp.status === "Redirect") headers.push(["Location", resp.location === "RouteHost" ? `${ORIGIN}/v1/elsewhere` : "https://evil.test/"]);
  if (resp.enc === "Gzip") headers.push(["Content-Encoding", "gzip"]);
  const inflight = { tag: "Idle", value: [] };
  if (replyFault(status, headers)) return { ...world, seen: seen.add("VErr"), inflight };
  const patterns = keyPatterns(Buffer.from(KEY));
  const shownHeaders = replyHeaders(headers, patterns).map(([name, value]) => `${name}: ${value}`).join("\n");
  const concealer = new Concealer(patterns);
  const shown = [...chunks(resp.body).map((chunk) => concealer.write(Buffer.from(chunk))), concealer.end()];
  seen.add(classify(shownHeaders)).add(classify(Buffer.concat(shown).toString("latin1")));
  return { ...world, seen, inflight };
}

function apply(world: World, step: SpecStep): World {
  switch (step.action) {
    case "receive": return receive(world, request(step.picks.r!));
    case "answer": return answer(world, response(step.picks.resp!));
    case "endRun": return { ...world, run: endRun(world.run) };
    default: throw new Error(`The model took an action the code has no counterpart for: ${step.action}`);
  }
}

const forwardTags = (forward: SpecValue) => {
  const f = forward as Record<string, SpecValue>;
  return { from: tagOf(f.from), via: tagOf(f.via), token: tagOf(f.token), method: tagOf(f.method), path: (f.path as SpecValue[]).map(tagOf) };
};
const observed = (world: World): Record<string, unknown> => ({
  alive: world.run.alive, seen: [...world.seen].sort(), keySentTo: [...world.keySentTo].sort(), forwarded: world.forwarded, inflight: world.inflight,
});
const expected = (state: SpecStep["state"]) => ({
  alive: state.alive, seen: (state.seen as SpecValue[]).map(tagOf).sort(), keySentTo: (state.keySentTo as SpecValue[]).map(tagOf).sort(),
  forwarded: (state.forwarded as SpecValue[]).map(forwardTags), inflight: state.inflight,
});

/** The model's rules, on what the code did. */
function rulesHold(world: World) {
  expect(world.seen.has("VKey")).toBe(false);                                     // keyStaysHome
  expect([...world.keySentTo].every((host) => host === "RouteHost")).toBe(true);  // onlyRouteHost
  for (const forward of world.forwarded) {
    const path = forward.path.map((segment) => SEGMENTS[segment] ?? segment);
    expect(forward.method).toBe("Post");                                          // scoped
    expect(path.every((segment) => segmentFault(segment) === undefined) && underPrefix(path, ["chat"])).toBe(true);
    expect([forward.via, forward.token]).toEqual(["RunChan", "Ph"]);              // runOnly
    expect(forward.from).toBe("Program");                                         // senderInRun
  }
  expect(world.deadForward).toBe(false);                                          // deadAfterRun
}

describe("specs/broker.qnt: the model's runs, replayed against the broker's rules", () => {
  const traces = specTraces("broker");
  test("there are runs to replay", () => { expect(traces.length).toBeGreaterThan(0); });
  for (const trace of traces) {
    test(trace.file, () => {
      let world = start();
      for (const [index, step] of trace.steps.entries()) {
        if (index > 0) world = apply(world, step);
        const where = `${trace.file}, step ${index} (${step.action})`;
        expect({ where, ...observed(world) }).toEqual({ where, ...expected(step.state) });
        rulesHold(world);
      }
    });
  }
});

describe("specs/broker.qnt: the model's scenarios, on the broker's rules", () => {
  const good: Req = { from: "Program", via: "RunChan", token: "Ph", method: "Post", path: ["Chat", "Other"], host: "RouteHost", phInBody: false };
  const okAnswer: Resp = { status: "Answer", location: "RouteHost", header: "Plain", body: "Plain", enc: "Identity" };
  const nothingForwarded = (world: World) => { expect(world.forwarded).toEqual([]); expect([...world.keySentTo]).toEqual([]); };

  test("allowedRequestTest: POST /chat/completions goes to the route's host with the key, and its answer comes back", () => {
    let world = receive(start(), good);
    expect(world.forwarded).toEqual([{ from: "Program", via: "RunChan", token: "Ph", method: "Post", path: ["Chat", "Other"] }]);
    expect([...world.keySentTo]).toEqual(["RouteHost"]);
    expect(world.inflight).toEqual({ tag: "Waiting", value: false });
    world = answer(world, okAnswer);
    expect([...world.seen].sort()).toEqual(["VOk", "VPh"]);
    expect(world.inflight).toEqual({ tag: "Idle", value: [] });
  });

  test("wrongPathRefusedTest: /completions and /chatty are not under /chat", () => {
    let world = receive(start(), { ...good, path: ["Other"] });
    world = receive(world, { ...good, path: ["Chatty"] });
    nothingForwarded(world);
    expect(world.seen.has("VErr")).toBe(true);
  });

  test("nonCanonicalRefusedTest: /chat/../completions, /chat/./completions and /chat//completions", () => {
    let world = start();
    for (const middle of ["DotDot", "Dot", "Empty"]) world = receive(world, { ...good, path: ["Chat", middle, "Other"] });
    nothingForwarded(world);
  });

  test("wrongMethodRefusedTest: DELETE on a route that allows POST", () => {
    nothingForwarded(receive(start(), { ...good, method: "Delete" }));
  });

  test("outsiderRefusedTest: an outsider on the loopback URL or another link, the placeholder on another link, a wrong placeholder", () => {
    let world = start();
    for (const change of [{ from: "Outsider" }, { from: "Outsider", via: "OtherChan" }, { via: "OtherChan" }, { token: "OtherPh" }]) world = receive(world, { ...good, ...change });
    nothingForwarded(world);
  });

  test("hostHeaderIgnoredTest: the program's Host header does not choose where the key goes", () => {
    expect([...receive(start(), { ...good, host: "OtherHost" }).keySentTo]).toEqual(["RouteHost"]);
  });

  test("reflectedKeyScrubbedTest: the key echoed in a header and split across two chunks of the body comes back masked", () => {
    const world = answer(receive(start(), good), { ...okAnswer, header: "KeyLit", body: "KeySplit" });
    expect([...world.seen].sort()).toEqual(["VPh", "VScrubbed"]);
  });

  test("compressedAnswerRefusedTest: a gzip answer is refused, whatever it holds", () => {
    const world = answer(receive(start(), good), { ...okAnswer, body: "KeyLit", enc: "Gzip" });
    expect([...world.seen].sort()).toEqual(["VErr", "VPh"]);
  });

  test("placeholderInBodyStaysPlaceholderTest: a placeholder in the body is sent on as the placeholder", () => {
    expect(receive(start(), { ...good, phInBody: true }).inflight).toEqual({ tag: "Waiting", value: false });
  });

  test("redirectNotFollowedTest: a redirect to another host goes no further and the key goes nowhere else", () => {
    const world = answer(receive(start(), good), { ...okAnswer, status: "Redirect", location: "OtherHost", header: "KeyLit" });
    expect([...world.keySentTo]).toEqual(["RouteHost"]);
    expect([...world.seen].sort()).toEqual(["VErr", "VPh"]);
  });

  test("deadAfterRunTest: after the run ended, a request that was allowed before is refused", () => {
    let world = answer(receive(start(), good), okAnswer);
    world = { ...world, run: endRun(world.run) };
    world = receive(world, good);
    expect(world.forwarded.length).toBe(1);
    expect(world.seen.has("VErr")).toBe(true);
    expect(world.deadForward).toBe(false);
  });
});
