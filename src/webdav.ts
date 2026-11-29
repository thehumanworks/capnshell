import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { errorMessage } from "./errors.js";

/*
 * The WebDAV cns mount speaks (docs/adr/0018-mount.md): classes 1 and 2, as much of RFC 4918 as
 * Finder, Windows' WebClient, GVFS, KIO and davfs2 use, over a Store that holds the files
 * (mount.ts). Every request, OPTIONS too, needs the mount's password; locks are granted and not
 * enforced, as they would lock nothing on the device.
 */

/** A file or folder as the drive shows it. */
export interface Resource { name: string; folder: boolean; size: number; mtimeMs: number }

/** What the drive holds, by the names below its root. Each method throws DavError for an answer other than success. */
export interface Store {
  /** What is at `path`; undefined when nothing is. `fresh`: asked for now, never kept from before, as for a read. */
  stat(path: string[], fresh?: boolean): Promise<Resource | undefined>;
  /** What the folder at `path` holds. */
  list(path: string[]): Promise<Resource[]>;
  /**
   * The file's bytes from `start` to before `end`, of the file `expected` describes, as its headers
   * say: a stream that errors, never one that ends early, when the file is found changed.
   */
  read(path: string[], start: number, end: number, expected: Resource): Promise<ReadableStream<Uint8Array>>;
  /** Save `body` as the file at `path`, whole or not at all; `check` sees what is there just before it is replaced. True when the file is new. */
  write(path: string[], body: ReadableStream<Uint8Array> | null, check?: (found: Resource | undefined) => void): Promise<boolean>;
  mkdir(path: string[]): Promise<void>;
  /** True when a file at `to` was replaced. */
  move(from: string[], to: string[], overwrite: boolean): Promise<boolean>;
  remove(path: string[]): Promise<void>;
  touch(path: string[], mtimeMs: number): Promise<void>;
}

/** An answer other than success, with its status, its text and any headers. */
export class DavError extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

export interface DavOptions {
  /** The files, or the files as the client that sent a request sees them. */
  store: Store | ((request: Request) => Store);
  /** The mount's password, which any user name goes with. */
  password: string;
  /** The port it listens on at 127.0.0.1, which requests must name. */
  port: number;
  /** Say a line on stderr. */
  say(message: string): void;
  /** Called for each request once it is authenticated, before it is served: a DavError it throws is the answer. */
  admit?(): void;
}

const REALM = "cns";
/** How long a Digest nonce is good for: then the client is asked again, without the password. */
const NONCE_MS = 10 * 60 * 1000;
/** Requests served at once; more wait their turn. */
const PARALLEL = 8;
/** The most a LOCK, PROPPATCH or MKCOL body may hold: each is a few hundred bytes of XML, or none. */
const BODY_BYTES = 64 * 1024;
/** The requests one Digest nonce may answer before the client is asked to take another. */
const NONCE_USES = 10_000;
/** What Windows' WebClient refuses until an administrator raises its limits. */
const WINDOWS_FILE_BYTES = 50_000_000;
const WINDOWS_LISTING_BYTES = 1_000_000;
const WEBCLIENT_KEY = String.raw`HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters`;
const ALLOW = "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK";
const LOCKS = `<D:supportedlock>${["exclusive", "shared"].map((scope) => `<D:lockentry><D:lockscope><D:${scope}/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>`).join("")}</D:supportedlock>`;

const md5 = (text: string) => createHash("md5").update(text).digest("hex");
/** Compare without telling, by the time it takes, how much matched. */
const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const escape = (value: string) => value.replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const text = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(`${message}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
const xml = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(`<?xml version="1.0" encoding="utf-8"?>\n${body}`, { status, headers: { "Content-Type": "application/xml; charset=utf-8", ...headers } });
const multistatus = (responses: string) => `<D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
/** The version a client compares: the size and the modification time. */
export const etag = (entry: Resource) => `"${entry.size.toString(16)}-${Math.floor(entry.mtimeMs).toString(16)}"`;
const href = (names: string[], folder: boolean) => `/${names.map(encodeURIComponent).join("/")}${folder && names.length ? "/" : ""}`;
const created = (made: boolean) => new Response(null, { status: made ? 201 : 204 });

/** The names in a URL's path, each decoded once; a trailing slash is allowed. Which names a device can hold is the store's to say. */
export function namesOf(url: URL): string[] {
  const segments = url.pathname.split("/").slice(1);
  if (segments.at(-1) === "") segments.pop();
  return segments.map((segment) => {
    let name: string;
    try { name = decodeURIComponent(segment); } catch { throw new DavError(400, `${segment} is not a name: its % escapes are not UTF-8.`); }
    if (!name || name === "." || name === ".." || /[/\0]/.test(name)) throw new DavError(400, `${JSON.stringify(name)} is not a name of a file or folder.`);
    return name;
  });
}

/** The single range a Range header asks for, as [start, end); undefined for the whole file, as for several ranges. */
export function rangeOf(header: string | null, size: number): [number, number] | "unsatisfiable" | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2]) || !size) return undefined;
  const [from, to] = [match[1] ? Number(match[1]) : undefined, match[2] ? Number(match[2]) : undefined];
  if (from !== undefined && to !== undefined && to < from) return undefined;
  const start = from ?? Math.max(0, size - to!);
  const end = from === undefined ? size : Math.min(size, to === undefined ? size : to + 1);
  return start >= size || end <= start ? "unsatisfiable" : [start, end];
}

/**
 * Digest (MD5, qop=auth) with a nonce that is an HMAC of its time, or Basic; any user name. The
 * challenge offers Digest alone: Bun joins two WWW-Authenticate headers into one, which RFC 7235
 * allows and some clients misread. Basic credentials sent anyway are taken.
 */
function authenticator(password: string): (request: Request) => Response | undefined {
  const key = randomBytes(32);
  // Each nonce's counts already answered, while it is good: a request seen on the way is not taken twice.
  const used = new Map<string, { until: number; counts: Set<string> }>();
  const sign = (time: string) => createHmac("sha256", key).update(time).digest("base64url").slice(0, 22);
  const challenge = (stale: boolean) => {
    const time = Date.now().toString(36);
    return text(401, "This drive needs the password cns mount printed.", {
      "WWW-Authenticate": `Digest realm="${REALM}", qop="auth", algorithm=MD5, nonce="${time}.${sign(time)}"${stale ? ", stale=TRUE" : ""}`,
    });
  };
  return (request) => {
    const given = request.headers.get("Authorization") ?? "";
    const basic = /^Basic\s+(\S+)$/i.exec(given);
    if (basic) {
      const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
      return decoded.includes(":") && same(decoded.slice(decoded.indexOf(":") + 1), password) ? undefined : challenge(false);
    }
    if (!/^Digest\s/i.test(given)) return challenge(false);
    const fields: Record<string, string> = Object.fromEntries([...given.slice(7).matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]*))/g)]
      .map((match) => [match[1]!.toLowerCase(), match[2] === undefined ? match[3]! : match[2].replace(/\\(.)/g, "$1")]));
    const { username = "", realm, nonce = "", uri = "", response = "", qop, nc = "", cnonce = "", algorithm } = fields;
    const [time = "", signature = ""] = nonce.split(".");
    if (realm !== REALM || !same(signature, sign(time)) || (algorithm && algorithm.toUpperCase() !== "MD5") || (qop && qop !== "auth")) return challenge(false);
    // The response covers the request it came with, and no other.
    const url = new URL(request.url);
    let covers: URL;
    try { covers = new URL(uri, url); } catch { return challenge(false); }
    if (covers.pathname !== url.pathname || covers.search !== url.search) return challenge(false);
    const ha1 = md5(`${username}:${REALM}:${password}`);
    const ha2 = md5(`${request.method}:${uri}`);
    if (!same(response.toLowerCase(), md5(qop ? `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${nonce}:${ha2}`))) return challenge(false);
    const now = Date.now();
    const since = parseInt(time, 36);
    if (!(now - since <= NONCE_MS)) return challenge(true);
    for (const [each, entry] of used) if (entry.until < now) used.delete(each);
    const uses = used.get(nonce) ?? { until: since + NONCE_MS, counts: new Set<string>() };
    used.set(nonce, uses);
    // Once taken, or once the nonce answered many, the client is asked to take a new nonce, without the password.
    const count = qop ? `${nc}:${cnonce}` : response.toLowerCase();
    if (uses.counts.has(count) || uses.counts.size >= NONCE_USES) return challenge(true);
    uses.counts.add(count);
    return undefined;
  };
}

/** A turn among `size`: what it resolves with ends the turn. */
function turns(size: number): () => Promise<() => void> {
  let free = size;
  const waiting: Array<() => void> = [];
  const release = () => { const next = waiting.shift(); if (next) next(); else free++; };
  return () => new Promise((resolve) => {
    if (free > 0) { free--; resolve(release); } else waiting.push(() => resolve(release));
  });
}

/** The preconditions a save carries, checked against what is there just before it is put in place. */
function preconditions(request: Request): ((found: Resource | undefined) => void) | undefined {
  const match = request.headers.get("If-Match");
  const none = request.headers.get("If-None-Match");
  const since = Date.parse(request.headers.get("If-Unmodified-Since") ?? "");
  if (match === null && none === null && Number.isNaN(since)) return undefined;
  const tags = (header: string) => header.split(",").map((each) => each.trim().replace(/^W\//, ""));
  return (found) => {
    const tag = found && etag(found);
    const failed = (match !== null && (!tag || !(match.trim() === "*" || tags(match).includes(tag))))
      || (none !== null && tag !== undefined && (none.trim() === "*" || tags(none).includes(tag)))
      || (!Number.isNaN(since) && found !== undefined && Math.floor(found.mtimeMs / 1000) * 1000 > since);
    if (failed) throw new DavError(412, "The file changed since this program read it, so it was not saved over: open it again, then save.");
  };
}

/** A request's small body, LOCK's, PROPPATCH's or MKCOL's: at most BODY_BYTES. */
async function small(request: Request): Promise<string> {
  const refused = () => new DavError(413, `cns mount takes at most ${BODY_BYTES / 1024} KiB with ${request.method}.`);
  if (Number(request.headers.get("Content-Length") ?? 0) > BODY_BYTES) throw refused();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) for await (const chunk of request.body) {
    if ((size += chunk.byteLength) > BODY_BYTES) throw refused();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** PROPPATCH's properties, by namespace and name, with their text. */
function properties(body: string): Array<{ space: string; name: string; value: string }> {
  const spaces = new Map([...body.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*"([^"]*)"/g)].map((match) => [match[1] ?? "", match[2]!]));
  return [...body.matchAll(/<(?:[\w.-]+:)?prop\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?prop\s*>/g)].flatMap((block) =>
    [...block[1]!.matchAll(/<(?:([\w.-]+):)?([\w.-]+)\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?\2\s*>)/g)]
      .map((match) => ({ space: spaces.get(match[1] ?? "") ?? "", name: match[2]!, value: match[3] ?? "" })));
}

/** The fetch handler of cns mount's server: each request checked, then answered from `store`. */
export function davHandler({ store: files, password, port, say, admit }: DavOptions): (request: Request) => Promise<Response> {
  // Only programs on this device that name it so: a page in a browser, or a name another site
  // points at 127.0.0.1 (DNS rebinding), sends another Host or an Origin.
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...port === 80 ? ["127.0.0.1", "localhost"] : []]);
  const authorized = authenticator(password);
  const turn = turns(PARALLEL);
  const said = new Set<string>();
  const once = (what: string, message: string) => { if (!said.has(what)) { said.add(what); say(message); } };
  const windowsLimit = (what: string, setting: string, limit: string) => once(setting, `Windows' WebDAV client refuses ${what} over ${limit} until an administrator raises ${setting} (4294967295 at most) under ${WEBCLIENT_KEY} and restarts it: net stop webclient, then net start webclient.`);

  /** The response for one entry of a listing. */
  const entry = (names: string[], found: Resource) => `<D:response><D:href>${escape(href(names, found.folder))}</D:href><D:propstat><D:prop>` +
    `<D:resourcetype>${found.folder ? "<D:collection/>" : ""}</D:resourcetype>${found.folder ? "" : `<D:getcontentlength>${found.size}</D:getcontentlength>`}` +
    `<D:getlastmodified>${new Date(found.mtimeMs).toUTCString()}</D:getlastmodified><D:getetag>${escape(etag(found))}</D:getetag>${LOCKS}` +
    "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
  const existing = async (store: Store, names: string[], fresh = false) => {
    const found = await store.stat(names, fresh);
    if (!found) throw new DavError(404, "Nothing is there.");
    return found;
  };
  const destination = (request: Request) => {
    const value = request.headers.get("Destination");
    let url: URL;
    try { url = new URL(value ?? "", request.url); } catch { throw new DavError(400, "MOVE and COPY need a Destination on this drive."); }
    if (!value || !hosts.has(url.host.toLowerCase())) throw new DavError(value ? 502 : 400, "MOVE and COPY need a Destination on this drive.");
    return namesOf(url);
  };

  async function serve(request: Request, names: string[], store: Store): Promise<Response> {
    const windows = /Microsoft-WebDAV-MiniRedir/i.test(request.headers.get("User-Agent") ?? "");
    switch (request.method) {
      case "OPTIONS": return new Response(null, { headers: { DAV: "1, 2", "MS-Author-Via": "DAV", Allow: ALLOW } });
      case "PROPFIND": {
        const depth = request.headers.get("Depth") ?? "infinity";
        if (depth !== "0" && depth !== "1") return xml(403, `<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>`);
        const found = await existing(store, names);
        const listed = depth === "1" && found.folder ? await store.list(names) : [];
        const body = multistatus([entry(names, found), ...listed.map((each) => entry([...names, each.name], each))].join(""));
        if (windows && Buffer.byteLength(body) > WINDOWS_LISTING_BYTES) windowsLimit("folder listings", "FileAttributesLimitInBytes", "1,000,000 bytes (about 2,500 entries)");
        if (windows && [found, ...listed].some((each) => !each.folder && each.size > WINDOWS_FILE_BYTES)) windowsLimit("files", "FileSizeLimitInBytes", "50,000,000 bytes");
        return xml(207, body);
      }
      case "GET": case "HEAD": {
        // Asked for now: a length kept from a listing would cut off, or pad, a file changed since.
        const found = await existing(store, names, true);
        const headers: Record<string, string> = { ETag: etag(found), "Last-Modified": new Date(found.mtimeMs).toUTCString(), "Accept-Ranges": "bytes" };
        if (found.folder) return new Response(null, { headers });
        if (windows && found.size > WINDOWS_FILE_BYTES) windowsLimit("files", "FileSizeLimitInBytes", "50,000,000 bytes");
        const range = rangeOf(request.headers.get("Range"), found.size);
        if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${found.size}` } });
        const [start, end] = range ?? [0, found.size];
        Object.assign(headers, { "Content-Length": String(end - start), "Content-Type": "application/octet-stream" },
          range ? { "Content-Range": `bytes ${start}-${end - 1}/${found.size}` } : {});
        const body = request.method === "HEAD" || end === start ? null : await store.read(names, start, end, found);
        return new Response(body, { status: range ? 206 : 200, headers });
      }
      case "PUT":
        if (!names.length) throw new DavError(405, "The drive's root is a folder.");
        if (request.headers.has("Content-Range")) throw new DavError(400, "cns mount takes a file whole: a PUT with Content-Range is refused.");
        return created(await store.write(names, request.body, preconditions(request)));
      case "MKCOL":
        if ((await small(request)).length) throw new DavError(415, "MKCOL takes no body.");
        await store.mkdir(names);
        return new Response(null, { status: 201 });
      case "DELETE":
        await store.remove(names);
        return new Response(null, { status: 204 });
      case "MOVE": case "COPY": {
        const to = destination(request);
        const overwrite = (request.headers.get("Overwrite") ?? "T").trim().toUpperCase() !== "F";
        if (to.join("/") === names.join("/")) throw new DavError(403, "The Destination is the source.");
        if (request.method === "MOVE") return created(!await store.move(names, to, overwrite));
        const found = await existing(store, names, true);
        if (found.folder) throw new DavError(403, "cns mount copies a file, not a folder: copy the files in it.");
        const there = await store.stat(to);
        if (there && !overwrite) throw new DavError(412, "The Destination exists, and Overwrite is F.");
        if (there?.folder) throw new DavError(403, "The Destination is a folder, which a copy does not replace.");
        try { return created(await store.write(to, await store.read(names, 0, found.size, found))); }
        catch (error) {
          // The read was cut off: the copy was never put in place.
          if (error instanceof DavError) throw error;
          throw new DavError(503, "The file changed, or the link to the device dropped, while it was copied, so the copy was not made: copy it again.", { "Retry-After": "1" });
        }
      }
      case "LOCK": {
        // Granted, never enforced: Finder mounts a drive without locks read-only, and Office asks for them.
        const body = await small(request);
        const seconds = Math.max(1, Math.min(3600, Number(/Second-(\d+)/i.exec(request.headers.get("Timeout") ?? "")?.[1] ?? 3600)));
        const refresh = !body.trim();
        const token = (refresh ? /<(opaquelocktoken:[^>]+)>/.exec(request.headers.get("If") ?? "")?.[1] : undefined) ?? `opaquelocktoken:${randomUUID()}`;
        // A lock on a name that is missing makes an empty file there (RFC 4918), by a safe save.
        const made = !refresh && names.length > 0 && !await store.stat(names) && await store.write(names, null);
        const owner = /<(?:[\w.-]+:)?owner\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?owner\s*>/.exec(body)?.[1]?.replace(/<[^>]*>/g, "").trim();
        const lock = `<D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:${/<(?:[\w.-]+:)?shared\b/.test(body) ? "shared" : "exclusive"}/></D:lockscope>` +
          `<D:depth>${request.headers.get("Depth") === "0" ? "0" : "infinity"}</D:depth>${owner ? `<D:owner>${escape(owner)}</D:owner>` : ""}<D:timeout>Second-${seconds}</D:timeout>` +
          `<D:locktoken><D:href>${escape(token)}</D:href></D:locktoken><D:lockroot><D:href>${escape(href(names, false))}</D:href></D:lockroot></D:activelock>`;
        return xml(made ? 201 : 200, `<D:prop xmlns:D="DAV:"><D:lockdiscovery>${lock}</D:lockdiscovery></D:prop>`, refresh ? {} : { "Lock-Token": `<${token}>` });
      }
      case "UNLOCK": return new Response(null, { status: 204 });
      case "PROPPATCH": {
        // Every property is taken and none kept, but Explorer's modification time, which the device sets.
        const set = properties(await small(request));
        const time = Date.parse(set.find((each) => each.name === "Win32LastModifiedTime")?.value ?? "");
        if (Number.isNaN(time)) await existing(store, names);
        else await store.touch(names, Math.max(0, time));
        const props = set.map(({ space, name }) => space ? `<x:${name} xmlns:x="${escape(space)}"/>` : `<${name} xmlns=""/>`).join("");
        return xml(207, multistatus(`<D:response><D:href>${escape(href(names, false))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`));
      }
      default: return text(405, `cns mount does not take ${request.method}.`, { Allow: ALLOW });
    }
  }

  return async (request) => {
    // A browser marks what a page sends: one that names another site, or none, is a page's.
    const site = request.headers.get("Sec-Fetch-Site");
    if (request.headers.has("Origin") || (site !== null && site !== "none" && site !== "same-origin") || !hosts.has((request.headers.get("Host") ?? "").toLowerCase())) {
      return text(403, `cns mount answers programs on this device that ask for 127.0.0.1:${port}, and no web page.`);
    }
    const challenge = authorized(request);
    if (challenge) return challenge;
    const done = await turn();
    try {
      admit?.();
      return await serve(request, namesOf(new URL(request.url)), typeof files === "function" ? files(request) : files);
    }
    catch (error) {
      if (error instanceof DavError) {
        if (error.status >= 500 && error.status !== 503 && error.status !== 507) say(`${request.method} ${new URL(request.url).pathname}: ${error.message}`);
        return text(error.status, error.message, error.headers);
      }
      say(`${request.method} ${new URL(request.url).pathname}: ${errorMessage(error)}`);
      return text(500, errorMessage(error));
    } finally { done(); }
  };
}
