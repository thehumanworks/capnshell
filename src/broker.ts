import { timingSafeEqual } from "node:crypto";
import { concealAll, patternsFor, type Patterns } from "./conceal.js";
import { parseReference, variableName, type SecretAddress } from "./refs.js";

/**
 * The rules of `cns run DEVICE --broker` (docs/adr/0032-brokering-a-key-to-another-device.md): a
 * command on DEVICE, the sandbox, calls an API with a key that stays on the device that ran
 * `cns run`, home. The model specs/broker.qnt, as pure steps: the code that listens, carries
 * requests, opens the key and calls the API (broker-sandbox.ts, broker-home.ts) calls these, and
 * src/broker.spec.test.ts replays the model's runs against them.
 *
 * The model's actions and the steps here:
 *
 *   receive(r)    on the sandbox, listenerAdmits: the connection comes from a process of the run
 *                 at home, brokerAdmits: this run's channel, this run's placeholder, the run is
 *                 alive, an allowed method, a canonical path under an allowed prefix
 *                 then upstreamRequest: the request built from the checked fields, the key in
 *                 Authorization only
 *   answer(resp)  replyFault: a redirect or a compressed body goes no further
 *                 replyHeaders, and conceal.ts's Concealer on the body: the key is masked
 *   endRun        endRun: nothing is forwarded after it
 */

/** The methods a route may allow, and allows when it names none. TRACE, which echoes the request with its key, never. */
export const ROUTE_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
/** Routes one run takes at most. */
export const MAX_ROUTES = 8;
/** A route's name: the first segment of its URL on the sandbox, and NAME_BASE_URL upper-cased. */
export const routeNamePattern = /^[a-z][a-z0-9_]{0,31}$/;
/** What a placeholder starts with, so that a person who sees one in a log knows what it is. */
export const PLACEHOLDER_PREFIX = "cns_ph_";
/** A placeholder: random, for one run. */
export const placeholderPattern = /^cns_ph_[A-Za-z0-9]{32}$/;

/** One route of --broker: where its key may go, and for which requests. */
export interface BrokerRoute {
  name: string;
  /** scheme://host[:port], as URL.origin writes it: the connection, the TLS name and Host, the only place the key goes. */
  origin: string;
  /** The URL's path, as segments; a request's path is appended to it. */
  base: string[];
  /** The mesh secret whose value is the key, sent as `Authorization: Bearer KEY`. */
  secret: SecretAddress;
  /** The paths below `base` a request may use, as segments: [[]] for every path. */
  prefixes: string[][];
  methods: string[];
}

/** A route in a run: its secret's variable on the sandbox holds `placeholder`, never the key. */
export interface RunRoute {
  route: BrokerRoute;
  variable: string;
  placeholder: string;
}

/** What home knows of one run. */
export interface BrokerRun {
  /** The run is alive, as home knows it: until the command's call on the link settles. */
  readonly alive: boolean;
  /** The run's channel: the object home handed the sandbox with the command, which alone reaches this run. */
  readonly channel: string;
  readonly routes: readonly RunRoute[];
}

/** A route of a run as it goes to the sandbox: no host, no secret, only what the command's variables need. */
export interface WireRoute { name: string; variable: string; placeholder: string }

/** A request's line and headers, as the sandbox's listener carries them to home. */
export interface RelayHead { method: string; target: string; headers: [string, string][] }
/** The rest of a request's body, or a reply's: each read gives the next chunk, or null at the end. */
export interface BodySource { read(): Promise<Uint8Array | null> }
/** Home's answer: the API's reply, filtered, or `message` from the broker itself. */
export interface BrokerReply { status: number; headers: [string, string][]; body?: BodySource; message?: string }
/** The run's channel, as the sandbox holds it: what home handed it with the command. */
export interface BrokerRelayApi { request(head: RelayHead, first: Uint8Array, more?: BodySource): Promise<BrokerReply> }
/** Bytes in one chunk of a body over the link at most. */
export const BODY_CHUNK_BYTES = 1024 * 1024;
/** A request's body home takes at most. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** NAME_BASE_URL for the route `name`. */
export const baseUrlVariable = (name: string) => `${name.toUpperCase()}_BASE_URL`;

// ------------------------------------------------------------------ routes, as --broker gives them

const fail = (text: string, why: string): never => {
  throw new Error(`--broker ${text}: ${why}`);
};

/**
 * Why `segment`, as it is written in a URL, is not canonical, or undefined: an empty segment
 * (`//`), `.` or `..`, an encoded dot, slash, backslash or percent sign, which a server may read
 * as one of those, or a character that a URL holds only encoded.
 */
export function segmentFault(segment: string): string | undefined {
  if (segment === "") return "an empty segment (// or a / at the end)";
  if (segment === "." || segment === "..") return `a ${segment} segment`;
  if (/%(?:2e|2f|5c|25|00)/i.test(segment)) return "an encoded dot, slash, backslash, percent sign or NUL";
  if (!/^(?:[A-Za-z0-9\-._~!$&'()*+,=:@]|%[0-9A-Fa-f]{2})+$/.test(segment)) return "a character that must be percent-encoded, or ;";
  return undefined;
}

/** A path written as /a/b, with or without a / at the end, as segments; "/" is none. */
function pathSegments(path: string, text: string, what: string): string[] {
  if (!path.startsWith("/")) fail(text, `${what} starts with /.`);
  if (path === "/") return [];
  const segments = path.slice(1).replace(/\/$/, "").split("/");
  for (const segment of segments) {
    const fault = segmentFault(segment);
    if (fault) fail(text, `${what} ${path} holds ${fault}.`);
  }
  return segments;
}

/**
 * Read one --broker: `NAME=https://HOST/BASE,bearer=cns://MESH/SECRET[,prefix=/PATH...][,method=M|M...]`.
 * Routes go to https hosts, or to http://127.0.0.1 and http://[::1] for tests.
 */
export function parseRoute(text: string): BrokerRoute {
  const equals = text.indexOf("=");
  const name = equals < 0 ? "" : text.slice(0, equals);
  if (!routeNamePattern.test(name)) fail(text, "write NAME=https://HOST/BASE,bearer=cns://MESH/SECRET, where NAME is lower-case letters, digits and _, starting with a letter, such as openai.");
  const [address = "", ...options] = text.slice(equals + 1).split(",");
  let url: URL;
  try { url = new URL(address); } catch { return fail(text, `${address || "(nothing)"} is not a URL. Write the API's base, such as https://api.openai.com/v1.`); }
  const local = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) fail(text, "the key goes only to an https URL (http only to 127.0.0.1 or [::1], for tests).");
  if (url.username || url.password) fail(text, "the URL holds no user or password; the key goes in the Authorization header.");
  if (address.includes("?") || address.includes("#")) fail(text, "the URL holds no query or fragment.");
  const base = pathSegments(url.pathname, text, "the URL's path");
  let secret: SecretAddress | undefined;
  const prefixes: string[][] = [];
  const methods = new Set<string>();
  for (const option of options) {
    const at = option.indexOf("=");
    const [key, value] = at < 0 ? [option, ""] : [option.slice(0, at), option.slice(at + 1)];
    if (key === "bearer") {
      if (secret) fail(text, "give bearer= once.");
      try { secret = parseReference(value); } catch (error) { fail(text, (error as Error).message); }
    } else if (key === "prefix") {
      prefixes.push(pathSegments(value, text, "prefix="));
    } else if (key === "method") {
      for (const method of value.split("|").map((each) => each.trim().toUpperCase())) {
        if (!(ROUTE_METHODS as readonly string[]).includes(method)) fail(text, `method= takes ${ROUTE_METHODS.join(", ")}, separated by |.`);
        methods.add(method);
      }
    } else fail(text, `${key || "(nothing)"} is not one of bearer=, prefix= and method=.`);
  }
  if (!secret) fail(text, "bearer=cns://MESH/SECRET names the mesh secret that holds the key.");
  return { name, origin: url.origin, base, secret: secret!, prefixes: prefixes.length ? prefixes : [[]], methods: methods.size ? [...methods] : [...ROUTE_METHODS] };
}

/** The variables of a run's routes, and why they cannot all be set: two routes of one name, or one variable for two secrets. */
export function routeVariables(routes: readonly BrokerRoute[]): { variables: string[]; baseUrls: string[] } {
  if (routes.length > MAX_ROUTES) throw new Error(`--broker takes at most ${MAX_ROUTES} routes.`);
  const names = new Set<string>();
  const secrets = new Map<string, string>();
  for (const route of routes) {
    if (names.has(route.name)) throw new Error(`--broker names the route ${route.name} twice; give each route its own name.`);
    names.add(route.name);
    const secret = `${route.secret.mesh}/${route.secret.name}`;
    const earlier = secrets.get(route.secret.name);
    if (earlier !== undefined && earlier !== secret) throw new Error(`--broker names cns://${earlier} and cns://${secret}, and the variable ${route.secret.name} holds one placeholder. Use one of them.`);
    secrets.set(route.secret.name, secret);
  }
  const baseUrls = routes.map((route) => baseUrlVariable(route.name));
  const both = baseUrls.find((variable) => secrets.has(variable));
  if (both) throw new Error(`--broker would set ${both} both to a placeholder and to a route's URL. Rename the route.`);
  return { variables: [...secrets.keys()], baseUrls };
}

// ------------------------------------------------------------------ the run

/** A run of `routes`, alive, on `channel`, with a placeholder for each secret's variable from `placeholders`. */
export function startRun(routes: readonly BrokerRoute[], placeholders: (variable: string) => string, channel: string): BrokerRun {
  routeVariables(routes);
  const made = new Map<string, string>();
  const placeholder = (variable: string) => {
    if (!made.has(variable)) made.set(variable, placeholders(variable));
    return made.get(variable)!;
  };
  return { alive: true, channel, routes: routes.map((route) => ({ route, variable: route.secret.name, placeholder: placeholder(route.secret.name) })) };
}

/** The routes as the sandbox gets them. */
export const wireRoutes = (run: BrokerRun): WireRoute[] => run.routes.map(({ route, variable, placeholder }) => ({ name: route.name, variable, placeholder }));

/** The command's variables on the sandbox: each secret's placeholder, and each route's base URL on the listener's `port`. */
export function sandboxVariables(routes: readonly WireRoute[], port: number): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const { name, variable, placeholder } of routes) {
    if (Object.hasOwn(variables, variable) && variables[variable] !== placeholder) throw new Error(`The broker gave the variable ${variable} two placeholders.`);
    variables[variable] = placeholder;
    variables[baseUrlVariable(name)] = `http://127.0.0.1:${port}/${name}`;
  }
  return variables;
}

/** The model's endRun: home learns the run ended, as the command's call settles or the link closes. */
export const endRun = (run: BrokerRun): BrokerRun => ({ ...run, alive: false });

// ------------------------------------------------------------------ receive: the sandbox's listener

/**
 * Design rule 1 of the model (relayAdmits): the listener on the sandbox's loopback puts a
 * connection on the run's channel only when the process at its other end is in the run's process
 * tree. `outside` is why it is not, or undefined when it is (loopback-sender.ts finds out).
 */
export function listenerAdmits(outside: string | undefined): Admission<true> {
  return outside === undefined ? { ok: true, checked: true } : { ok: false, status: 403, reason: `this connection does not come from a process of the run: ${outside}` };
}

// ------------------------------------------------------------------ receive: home

/** A request as the sandbox's listener read it, and the channel it reached home on. */
export interface BrokeredRequest {
  via: string;
  method: string;
  /** The request's target, as the program wrote it: /NAME/PATH?QUERY. */
  target: string;
  headers: readonly (readonly [string, string])[];
}

/** A request home may send on: every field it is built from has been checked. */
export interface CheckedRequest {
  route: RunRoute;
  method: string;
  /** The path below the route's base, canonical and under one of its prefixes. */
  path: string[];
  query?: string;
  /** The headers that pass, lower-cased: PASSED_HEADERS only. */
  headers: [string, string][];
}

export type Admission<T> = { ok: true; checked: T } | { ok: false; status: number; reason: string };

/**
 * The ordinary headers a request takes upstream, besides the Authorization header home writes
 * and the Accept-Encoding: identity it asks for. Nothing that names a host, a path or a method
 * (Host, Forwarded, X-Forwarded-*, X-Original-URL, X-HTTP-Method-Override), and nothing that
 * frames the message (Content-Length, Transfer-Encoding): the request is built anew.
 */
export const PASSED_HEADERS: ReadonlySet<string> = new Set([
  "accept", "accept-language", "cache-control", "content-language", "content-type", "idempotency-key", "if-match", "if-modified-since",
  "if-none-match", "if-unmodified-since", "prefer", "user-agent", "x-request-id",
  // What model APIs read to choose a version or a project; none routes a request.
  "openai-organization", "openai-project", "openai-beta", "anthropic-version", "anthropic-beta", "x-github-api-version",
]);

const refused = (status: number, reason: string): Admission<never> => ({ ok: false, status, reason });

/** Whether two placeholders are the same, in a time that does not tell how much of one was right. */
function samePlaceholder(given: string, expected: string): boolean {
  const a = Buffer.from(given, "latin1");
  const b = Buffer.from(expected, "latin1");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Why `path` is not under one of `prefixes`, compared segment by segment, or undefined. */
export const underPrefix = (path: readonly string[], prefix: readonly string[]) =>
  path.length >= prefix.length && prefix.every((segment, index) => path[index] === segment);

/**
 * The model's brokerAdmits: home forwards a request only if the run is alive, it came on the run's
 * channel with the run's placeholder in Authorization, its method is allowed and its path is
 * canonical and under an allowed prefix, segment by segment. The request's Host and any other
 * header that is not an ordinary one are dropped here, never checked: they are not passed on.
 */
export function brokerAdmits(run: BrokerRun, request: BrokeredRequest): Admission<CheckedRequest> {
  if (!run.alive) return refused(403, "the run has ended.");
  if (request.via !== run.channel) return refused(403, "this request did not come on the run's own link.");
  const { target } = request;
  if (!target.startsWith("/")) return refused(400, "the request's target is not a path, such as /NAME/PATH.");
  if (target.includes("#") || !/^[\x21-\x7e]*$/.test(target)) return refused(400, "the request's target holds a fragment or a character that must be encoded.");
  const at = target.indexOf("?");
  const segments = (at < 0 ? target : target.slice(0, at)).slice(1).split("/");
  const query = at < 0 ? undefined : target.slice(at + 1);
  const name = segments[0]!;
  const route = run.routes.find((each) => each.route.name === name);
  if (!route) return refused(404, `this run has no route ${JSON.stringify(name.slice(0, 64))}; its routes are ${run.routes.map((each) => each.route.name).join(", ")}.`);
  const authorization = request.headers.filter(([header]) => header.toLowerCase() === "authorization").map(([, value]) => value);
  const token = authorization.length === 1 ? /^Bearer +(\S+) *$/i.exec(authorization[0]!)?.[1] : undefined;
  if (token === undefined || !samePlaceholder(token, route.placeholder)) {
    return refused(403, `the request does not carry this run's placeholder as Authorization: Bearer $${route.variable}.`);
  }
  const method = request.method;
  if (!route.route.methods.includes(method)) return refused(403, `the route ${name} does not allow ${method.slice(0, 16)}; it allows ${route.route.methods.join(", ")}.`);
  const path = segments.slice(1);
  for (const segment of path) {
    const fault = segmentFault(segment);
    if (fault) return refused(403, `the path holds ${fault}.`);
  }
  if (!route.route.prefixes.some((prefix) => underPrefix(path, prefix))) {
    return refused(403, `the route ${name} allows only paths under ${route.route.prefixes.map((prefix) => `/${prefix.join("/")}`).join(", ")}.`);
  }
  const headers = request.headers.flatMap(([header, value]): [string, string][] => PASSED_HEADERS.has(header.toLowerCase()) ? [[header.toLowerCase(), value]] : []);
  return { ok: true, checked: { route, method, path, ...query === undefined ? {} : { query }, headers } };
}

/** The request home sends the route's host: built from the checked fields alone. */
export interface UpstreamRequest {
  url: string;
  method: string;
  headers: [string, string][];
  /** The program's body, unchanged, or none for GET and HEAD. */
  body?: Uint8Array;
}

/** Why the program's `body` cannot go with `checked`, or undefined. */
export const bodyFault = (checked: CheckedRequest, body: Uint8Array): string | undefined =>
  (checked.method === "GET" || checked.method === "HEAD") && body.length ? `a ${checked.method} request carries no body.` : undefined;

/**
 * The model's forward: the upstream request, built from the checked fields. The scheme, host and
 * port are the route's, so the connection, the TLS name and Host are its; the path is the checked
 * one; the key goes in Authorization and nowhere else (design rule 2), and a placeholder the
 * program wrote anywhere else is sent on as it is. The body is the program's, never rewritten.
 * Accept-Encoding: identity asks for a body the reply's filter can read (design rule 3).
 */
export function upstreamRequest(checked: CheckedRequest, key: string, body: Uint8Array): UpstreamRequest {
  const { route } = checked.route;
  const path = [...route.base, ...checked.path].join("/");
  return {
    url: `${route.origin}/${path}${checked.query === undefined ? "" : `?${checked.query}`}`,
    method: checked.method,
    headers: [["authorization", `Bearer ${key}`], ["accept-encoding", "identity"], ...checked.headers],
    ...checked.method === "GET" || checked.method === "HEAD" ? {} : { body },
  };
}

/** Why `key` cannot be sent in an Authorization header and concealed in a reply, or undefined. */
export function keyFault(key: Uint8Array, minimum: number): string | undefined {
  if (key.length < minimum) return `it is shorter than ${minimum} bytes, too short to find in a reply.`;
  if (!key.every((byte) => byte >= 0x21 && byte <= 0x7e)) return "it holds a character an Authorization header cannot carry: only visible ASCII without spaces.";
  return undefined;
}

/**
 * What the reply's filter masks: the key and its forms as concealing knows them (conceal.ts), and
 * the same for the key in lower case, as fetch lower-cases a header's name and an API could echo
 * the key as one.
 */
export function keyPatterns(key: Uint8Array): Patterns {
  const lower = Buffer.from(Buffer.from(key).toString("latin1").toLowerCase(), "latin1");
  return patternsFor(lower.equals(key) ? [key] : [key, lower]).patterns;
}

// ------------------------------------------------------------------ answer

/**
 * Why a reply goes no further than home, or undefined. A redirect is not followed and not passed
 * on (the model: the sandbox gets an error and no Location); 304 Not Modified is no redirect. A
 * body in any content encoding but identity is refused, as the filter cannot find the key in
 * compressed bytes (design rule 3). The reasons hold nothing the API wrote, which could hold the key.
 */
export function replyFault(status: number, headers: readonly (readonly [string, string])[]): string | undefined {
  if (status >= 300 && status < 400 && status !== 304) return `the API answered with a redirect (${status}), which the broker does not follow.`;
  const encodings = headers.filter(([name]) => name.toLowerCase() === "content-encoding")
    .flatMap(([, value]) => value.split(",")).map((each) => each.trim().toLowerCase()).filter(Boolean);
  if (encodings.some((encoding) => encoding !== "identity")) return "the API answered with a compressed body, in which the broker could not find the key.";
  return undefined;
}

/** Headers that frame a message on one hop, which the sandbox's listener writes anew. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "content-length", "content-encoding"]);

/** `text`, a header's name or value, with the key masked. */
const concealed = (patterns: Patterns, text: string) => Buffer.from(concealAll(patterns, Buffer.from(text, "latin1"))).toString("latin1");

/**
 * The reply's headers as the sandbox gets them: each value with the key masked, and a header
 * whose name holds the key left out. Content-Length is left out as masking changes the body's
 * length; the listener frames the body itself.
 */
export function replyHeaders(headers: readonly (readonly [string, string])[], patterns: Patterns): [string, string][] {
  return headers.flatMap(([name, value]): [string, string][] => {
    const lower = name.toLowerCase();
    if (HOP_HEADERS.has(lower) || concealed(patterns, lower) !== lower) return [];
    return [[lower, concealed(patterns, value)]];
  });
}
