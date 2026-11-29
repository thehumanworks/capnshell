import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { davHandler, DavError, namesOf, rangeOf, type Resource, type Store } from "./webdav.js";

const md5 = (text: string) => createHash("md5").update(text).digest("hex");

/** A drive of files in memory, by name, at its root. */
function memory(files: Record<string, string | number>): Store {
  const at = (path: string[]) => path.join("/");
  const resource = (name: string): Resource | undefined => name === "" ? { name, folder: true, size: 0, mtimeMs: 0 }
    : name in files ? { name, folder: false, size: typeof files[name] === "number" ? files[name] : files[name]!.length, mtimeMs: 1000 } : undefined;
  return {
    stat: async (path) => resource(at(path)),
    list: async () => Object.keys(files).map((name) => resource(name)!),
    read: async (path, start, end) => new Response(String(files[at(path)]).slice(start, end)).body!,
    async write(path, body, check) {
      check?.(resource(at(path)));
      const made = !(at(path) in files);
      files[at(path)] = await new Response(body).text();
      return made;
    },
    mkdir: async () => { throw new DavError(403, "no folders"); },
    move: async () => false,
    remove: async () => {},
    touch: async () => {},
  };
}

test("every request needs the password, by Digest for the request it covers, once, or by Basic, from 127.0.0.1 or localhost alone, and no web page", async () => {
  let admitted = 0;
  const handle = davHandler({ store: memory({}), password: "secret", port: 4918, say: () => {}, admit: () => { admitted++; } });
  const ask = (headers: Record<string, string>, url = "http://127.0.0.1:4918/") => handle(new Request(url, { method: "OPTIONS", headers: { Host: "127.0.0.1:4918", ...headers } }));
  const challenge = await ask({});
  assert.equal(challenge.status, 401);
  const nonce = /nonce="([^"]+)"/.exec(challenge.headers.get("WWW-Authenticate")!)![1]!;
  const digest = (uri: string, password = "secret", method = "OPTIONS", nc = "00000001") => {
    const ha1 = md5(`WORKGROUP\\me:cns:${password}`);
    const response = md5(`${ha1}:${nonce}:${nc}:abc:auth:${md5(`${method}:${uri}`)}`);
    return { Authorization: `Digest username="WORKGROUP\\\\me", realm="cns", nonce="${nonce}", uri="${uri}", qop=auth, nc=${nc}, cnonce="abc", response="${response}"` };
  };
  assert.equal(admitted, 0, "nothing unauthenticated is let in");
  assert.equal((await ask(digest("/"))).status, 200);
  assert.equal(admitted, 1);
  // The same answer again, as one seen on the way would be: the client is asked to take a new nonce.
  const replayed = await ask(digest("/"));
  assert.equal(replayed.status, 401);
  assert.match(replayed.headers.get("WWW-Authenticate")!, /stale=TRUE/);
  assert.equal((await ask(digest("/", "secret", "OPTIONS", "00000002"))).status, 200);
  assert.equal((await ask(digest("/"), "http://127.0.0.1:4918/other")).status, 401, "another request");
  assert.equal((await ask(digest("/", "guess"))).status, 401);
  assert.equal((await ask(digest("/", "secret", "GET"))).status, 401, "another method");
  assert.equal((await ask({ Authorization: digest("/").Authorization.replace(nonce, `${nonce.split(".")[0]}.forged`) })).status, 401);
  assert.equal((await ask({ Authorization: `Basic ${btoa("anyone:secret")}` })).status, 200);
  assert.equal((await ask({ Authorization: `Basic ${btoa("anyone:secret2")}` })).status, 401);
  assert.equal((await ask({ Authorization: `Basic ${btoa("anyone:secret")}`, Host: "localhost:4918" })).status, 200);
  for (const headers of [{ Host: "127.0.0.1:80" }, { Host: "attacker.example:4918" }, { Origin: "http://127.0.0.1:4918" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }] as Array<Record<string, string>>) {
    assert.equal((await ask({ Authorization: `Basic ${btoa("anyone:secret")}`, ...headers })).status, 403, JSON.stringify(headers));
  }
  for (const site of ["none", "same-origin"]) assert.equal((await ask({ Authorization: `Basic ${btoa("anyone:secret")}`, "Sec-Fetch-Site": site })).status, 200, site);
});

test("listings, ranges, preconditions and Windows' limits", async () => {
  const said: string[] = [];
  const files: Record<string, string | number> = { "a.txt": "0123456789", "huge.iso": 60_000_000 };
  const handle = davHandler({ store: memory(files), password: "pw", port: 4918, say: (line) => said.push(line) });
  const ask = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    handle(new Request(`http://127.0.0.1:4918${path}`, { method, body, headers: { Host: "127.0.0.1:4918", Authorization: `Basic ${btoa("cns:pw")}`, ...headers } }));
  assert.equal((await ask("PROPFIND", "/")).status, 403, "no Depth is infinity");
  const windows = { "User-Agent": "Microsoft-WebDAV-MiniRedir/10.0.19045", Depth: "1" };
  const listed = await ask("PROPFIND", "/", windows);
  assert.equal(listed.status, 207);
  assert.match(await listed.text(), /<D:href>\/a\.txt<\/D:href><D:propstat><D:prop><D:resourcetype><\/D:resourcetype><D:getcontentlength>10<\/D:getcontentlength>/);
  await ask("PROPFIND", "/", windows);
  await ask("GET", "/huge.iso", { "User-Agent": windows["User-Agent"] });
  assert.equal(said.length, 1, "said once");
  assert.match(said[0]!, /^Windows' WebDAV client refuses files over 50,000,000 bytes until an administrator raises FileSizeLimitInBytes \(4294967295 at most\) under HKLM\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters/);
  assert.equal((await ask("PUT", "/a.txt", { "If-None-Match": "*" }, "new")).status, 412);
  assert.equal((await ask("PUT", "/a.txt", { "If-Match": "\"a-3e8\"" }, "new")).status, 204);
  assert.equal(files["a.txt"], "new");
  assert.equal((await ask("PUT", "/b.txt", { "If-Unmodified-Since": new Date(0).toUTCString() }, "b")).status, 201);
  assert.equal((await ask("ACL", "/")).status, 405);
  // A LOCK, PROPPATCH or MKCOL body is a little XML, or none.
  for (const method of ["LOCK", "PROPPATCH", "MKCOL"]) assert.equal((await ask(method, "/a.txt", {}, "x".repeat(64 * 1024 + 1))).status, 413, method);

  assert.deepEqual([rangeOf("bytes=2-4", 10), rangeOf("bytes=7-", 10), rangeOf("bytes=-3", 10), rangeOf("bytes=5-99", 10)], [[2, 5], [7, 10], [7, 10], [5, 10]]);
  assert.deepEqual([rangeOf("bytes=0-1,4-5", 10), rangeOf("bytes=4-2", 10), rangeOf("items=0-1", 10), rangeOf(null, 10), rangeOf("bytes=0-", 0)], [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(rangeOf("bytes=10-", 10), "unsatisfiable");
  assert.deepEqual(namesOf(new URL("http://h/a%20b/c/")), ["a b", "c"]);
  assert.throws(() => namesOf(new URL("http://h/a%2Fb")), /is not a name/);
  assert.throws(() => namesOf(new URL("http://h/a//b")), /is not a name/);
  assert.throws(() => namesOf(new URL("http://h/%E0%A4%A")), /not UTF-8/);
});
