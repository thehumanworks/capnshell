import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  brokerAdmits, keyFault, keyPatterns, parseRoute, replyFault, replyHeaders, routeVariables, sandboxVariables, segmentFault, startRun, upstreamRequest,
  type BrokeredRequest,
} from "./broker.js";
import { newPlaceholder } from "./broker-home.js";
import { brokerUnsupported } from "./broker-sandbox.js";
import { startBroker } from "./commands/broker-cli.js";
import type { ShellInfo } from "./shell.js";
import { MASK } from "./conceal.js";
import { lsofHolds, parsePs, processTree, senderOutsideRun, statParent, tcpInode } from "./loopback-sender.js";

// The rules of cns run --broker (src/broker.ts) as tables; broker.spec.test.ts replays the model's
// runs against them and broker-e2e.test.ts runs them for real.

describe("parseRoute: one --broker", () => {
  test("reads a route, with the defaults of a route that names no prefix or method", () => {
    expect(parseRoute("openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat,prefix=/embeddings/,method=post|GET")).toEqual({
      name: "openai", origin: "https://api.openai.com", base: ["v1"], secret: { mesh: "home", name: "OPENAI_API_KEY" },
      prefixes: [["chat"], ["embeddings"]], methods: ["POST", "GET"],
    });
    expect(parseRoute("gh=https://api.github.com/,bearer=cns://work/GITHUB_PAT")).toMatchObject({
      origin: "https://api.github.com", base: [], prefixes: [[]], methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    });
    expect(parseRoute("local=http://127.0.0.1:8080/v1,bearer=cns://home/K,prefix=/").origin).toBe("http://127.0.0.1:8080");
    expect(parseRoute("local=http://[::1]:8080,bearer=cns://home/K").origin).toBe("http://[::1]:8080");
  });

  test.each([
    ["https://api.openai.com/v1,bearer=cns://home/K", /NAME=https:\/\/HOST\/BASE/],
    ["OpenAI=https://api.openai.com/v1,bearer=cns://home/K", /lower-case letters/],
    ["my-api=https://api.openai.com/v1,bearer=cns://home/K", /lower-case letters/],
    ["openai=api.openai.com,bearer=cns://home/K", /api\.openai\.com is not a URL/],
    ["openai=http://api.openai.com/v1,bearer=cns://home/K", /only to an https URL/],
    ["openai=http://localhost:8080/v1,bearer=cns://home/K", /only to an https URL/],
    ["openai=https://me:pw@api.openai.com/v1,bearer=cns://home/K", /no user or password/],
    ["openai=https://api.openai.com/v1?x=1,bearer=cns://home/K", /no query or fragment/],
    ["openai=https://api.openai.com/v1//x,bearer=cns://home/K", /an empty segment/],
    ["openai=https://api.openai.com/v1", /bearer=cns:\/\/MESH\/SECRET names/],
    ["openai=https://api.openai.com/v1,bearer=home:K", /is not a reference to a mesh secret/],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,bearer=cns://home/L", /give bearer= once/],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,prefix=chat", /prefix= starts with \//],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,prefix=/chat/../admin", /a \.\. segment/],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,prefix=//", /an empty segment/],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,method=TRACE", /method= takes GET, HEAD, POST, PUT, PATCH, DELETE/],
    ["openai=https://api.openai.com/v1,bearer=cns://home/K,header=x", /header is not one of bearer=, prefix= and method=/],
  ])("refuses %s", (text, message) => {
    expect(() => parseRoute(text)).toThrow(message);
  });
});

test("routeVariables: one variable per secret, one route per name, and no variable set twice", () => {
  const route = (text: string) => parseRoute(text);
  expect(routeVariables([route("a=https://a.test,bearer=cns://home/KEY"), route("b=https://b.test,bearer=cns://home/KEY")]))
    .toEqual({ variables: ["KEY"], baseUrls: ["A_BASE_URL", "B_BASE_URL"] });
  expect(() => routeVariables([route("a=https://a.test,bearer=cns://home/KEY"), route("a=https://b.test,bearer=cns://home/OTHER")])).toThrow(/names the route a twice/);
  expect(() => routeVariables([route("a=https://a.test,bearer=cns://home/KEY"), route("b=https://b.test,bearer=cns://work/KEY")]))
    .toThrow(/--broker names cns:\/\/home\/KEY and cns:\/\/work\/KEY, and the variable KEY holds one placeholder\./);
  expect(() => routeVariables([route("a=https://a.test,bearer=cns://home/B_BASE_URL"), route("b=https://b.test,bearer=cns://home/K")])).toThrow(/would set B_BASE_URL both/);
  expect(() => routeVariables(Array.from({ length: 9 }, (_, index) => route(`r${index}=https://a.test,bearer=cns://home/K`)))).toThrow(/at most 8 routes/);
});

test("segmentFault: what makes a path's segment not canonical", () => {
  for (const good of ["chat", "completions", "v1", "a-b_c.d~e", "user@host", "x%20y", "%41", "a:b", "...", ".x", "x."]) expect(segmentFault(good)).toBeUndefined();
  for (const bad of ["", ".", "..", "%2e", "%2E%2e", ".%2e", "a%2fb", "a%2Fb", "a%5cb", "%252e", "a%00", "a;b", "..;", "a b", "a\\b", "ä", "a?b", "a#b"]) {
    expect(segmentFault(bad)).toBeDefined();
  }
});

describe("brokerAdmits: what home forwards", () => {
  const route = parseRoute("openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat,method=POST|GET");
  const placeholder = `cns_ph_${"p".repeat(32)}`;
  const run = startRun([route], () => placeholder, "chan");
  const request = (change: Partial<BrokeredRequest> = {}): BrokeredRequest => ({
    via: "chan", method: "POST", target: "/openai/chat/completions", headers: [["Authorization", `Bearer ${placeholder}`]], ...change,
  });
  const refusal = (change: Partial<BrokeredRequest>, live = run) => {
    const admitted = brokerAdmits(live, request(change));
    return admitted.ok ? "forwarded" : `${admitted.status} ${admitted.reason}`;
  };

  test("forwards a request on the run's channel with its placeholder, keeping only the ordinary headers", () => {
    const admitted = brokerAdmits(run, request({
      target: "/openai/chat/completions?stream=true&x=$PH",
      headers: [["authorization", `bearer  ${placeholder}`], ["Host", "evil.test"], ["Content-Type", "application/json"], ["OpenAI-Beta", "assistants=v2"],
        ["X-Forwarded-Host", "evil.test"], ["X-Original-URL", "/admin"], ["X-HTTP-Method-Override", "DELETE"], ["Content-Length", "9"], ["Cookie", "a=b"]],
    }));
    expect(admitted).toEqual({ ok: true, checked: {
      route: run.routes[0]!, method: "POST", path: ["chat", "completions"], query: "stream=true&x=$PH",
      headers: [["content-type", "application/json"], ["openai-beta", "assistants=v2"]],
    } });
    expect(refusal({ target: "/openai/chat" })).toBe("forwarded");
  });

  test.each([
    [{ via: "another" }, /^403 this request did not come on the run's own link\.$/],
    [{ headers: [] }, /^403 the request does not carry this run's placeholder as Authorization: Bearer \$OPENAI_API_KEY\.$/],
    [{ headers: [["Authorization", `Bearer cns_ph_${"q".repeat(32)}`]] }, /does not carry this run's placeholder/],
    [{ headers: [["Authorization", `Bearer ${placeholder}x`]] }, /does not carry this run's placeholder/],
    [{ headers: [["Authorization", `Basic ${placeholder}`]] }, /does not carry this run's placeholder/],
    [{ headers: [["Authorization", `Bearer ${placeholder}`], ["Authorization", `Bearer ${placeholder}`]] }, /does not carry this run's placeholder/],
    [{ method: "DELETE" }, /^403 the route openai does not allow DELETE; it allows POST, GET\.$/],
    [{ target: "/openai/chatty" }, /^403 the route openai allows only paths under \/chat\.$/],
    [{ target: "/openai" }, /allows only paths under \/chat/],
    [{ target: "/openai/admin/chat" }, /allows only paths under \/chat/],
    [{ target: "/openai/chat/../admin" }, /^403 the path holds a \.\. segment\.$/],
    [{ target: "/openai/chat/./x" }, /a \. segment/],
    [{ target: "/openai/chat//x" }, /an empty segment/],
    [{ target: "/openai/chat/" }, /an empty segment/],
    [{ target: "/openai/chat/%2e%2e/admin" }, /an encoded dot/],
    [{ target: "/openai/chat%2fx" }, /an encoded dot/],
    [{ target: "/openai/CHAT/x" }, /allows only paths under \/chat/],
    [{ target: "/anthropic/v1/messages" }, /^404 this run has no route "anthropic"; its routes are openai\.$/],
    [{ target: "https://evil.test/openai/chat" }, /^400 the request's target is not a path/],
    [{ target: "*" }, /^400 the request's target is not a path/],
    [{ target: "/openai/chat#x" }, /^400 the request's target holds a fragment/],
    [{ target: "/openai/chat/ä" }, /^400 the request's target holds a fragment or a character/],
  ] as [Partial<BrokeredRequest>, RegExp][])("refuses %j", (change, reason) => {
    expect(refusal(change)).toMatch(reason);
  });

  test("refuses everything once the run has ended", () => {
    expect(refusal({}, { ...run, alive: false })).toBe("403 the run has ended.");
  });
});

test("upstreamRequest: built from the checked fields, with the key in Authorization alone", () => {
  const route = parseRoute("openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY");
  const run = startRun([route], () => `cns_ph_${"p".repeat(32)}`, "chan");
  const admitted = brokerAdmits(run, { via: "chan", method: "POST", target: "/openai/chat/completions?n=1", headers: [["Authorization", `Bearer cns_ph_${"p".repeat(32)}`], ["Accept", "*/*"]] });
  if (!admitted.ok) throw new Error(admitted.reason);
  const body = Buffer.from("{}");
  expect(upstreamRequest(admitted.checked, "sk-key", body)).toEqual({
    url: "https://api.openai.com/v1/chat/completions?n=1", method: "POST",
    headers: [["authorization", "Bearer sk-key"], ["accept-encoding", "identity"], ["accept", "*/*"]], body,
  });
  expect(upstreamRequest({ ...admitted.checked, method: "GET", path: [] }, "sk-key", new Uint8Array(0))).toEqual({
    url: "https://api.openai.com/v1?n=1", method: "GET", headers: [["authorization", "Bearer sk-key"], ["accept-encoding", "identity"], ["accept", "*/*"]],
  });
});

test("keyFault: a key must be long enough to find and fit an Authorization header", () => {
  expect(keyFault(Buffer.from("sk-abcd"), 4)).toBeUndefined();
  expect(keyFault(Buffer.from("abc"), 4)).toMatch(/shorter than 4 bytes/);
  for (const bad of ["two words", "line\nbreak", "tab\there", "ünïcode"]) expect(keyFault(Buffer.from(bad), 4)).toMatch(/only visible ASCII/);
});

test("replyFault: redirects and compressed bodies go no further; the reasons hold nothing the API wrote", () => {
  for (const status of [301, 302, 303, 307, 308, 300]) expect(replyFault(status, [["Location", "https://evil.test/sk-key"]])).toBe(`the API answered with a redirect (${status}), which the broker does not follow.`);
  for (const status of [200, 201, 204, 304, 404, 500]) expect(replyFault(status, [["Content-Type", "text/plain"]])).toBeUndefined();
  for (const encoding of ["gzip", "br", "zstd", "deflate", "identity, gzip", "sk-key"]) {
    expect(replyFault(200, [["Content-Encoding", encoding]])).toBe("the API answered with a compressed body, in which the broker could not find the key.");
  }
  expect(replyFault(200, [["content-encoding", "identity"]])).toBeUndefined();
});

test("replyHeaders: the key masked in every value, a header named by the key left out, framing headers dropped", () => {
  const patterns = keyPatterns(Buffer.from("sk-SecretKey123"));
  expect(replyHeaders([
    ["Content-Type", "application/json"], ["X-Echo", "Bearer sk-SecretKey123"], ["x-b64", Buffer.from("sk-SecretKey123").toString("base64")],
    ["sk-secretkey123", "named by the key, lower-cased as fetch writes names"], ["Content-Length", "99"], ["Transfer-Encoding", "chunked"], ["Connection", "close"],
    ["Set-Cookie", "a=1"], ["Set-Cookie", "b=sk-SecretKey123"],
  ], patterns)).toEqual([
    ["content-type", "application/json"], ["x-echo", `Bearer ${MASK}`], ["x-b64", MASK], ["set-cookie", "a=1"], ["set-cookie", `b=${MASK}`],
  ]);
});

test("the command's variables: each secret's placeholder and each route's URL on the listener", () => {
  const run = startRun([parseRoute("openai=https://a.test,bearer=cns://home/OPENAI_API_KEY"), parseRoute("compat=https://b.test,bearer=cns://home/OPENAI_API_KEY")], newPlaceholder, "chan");
  const [first, second] = run.routes;
  expect(first!.placeholder).toBe(second!.placeholder);
  expect(sandboxVariables(run.routes.map(({ route, variable, placeholder }) => ({ name: route.name, variable, placeholder })), 5555)).toEqual({
    OPENAI_API_KEY: first!.placeholder, OPENAI_BASE_URL: "http://127.0.0.1:5555/openai", COMPAT_BASE_URL: "http://127.0.0.1:5555/compat",
  });
  const placeholders = new Set(Array.from({ length: 200 }, newPlaceholder));
  expect(placeholders.size).toBe(200);
  for (const placeholder of placeholders) expect(placeholder).toMatch(/^cns_ph_[A-Za-z0-9]{32}$/);
});

test("the broker runs where the listener can tell which process connected: macOS and Linux", () => {
  expect(brokerUnsupported("darwin")).toBeUndefined();
  expect(brokerUnsupported("linux")).toBeUndefined();
  expect(brokerUnsupported("win32", "pc")).toBe("--broker needs a device on macOS or Linux, and pc runs Windows, so nothing was started there.");
  expect(brokerUnsupported("freebsd")).toBe("--broker needs a device on macOS or Linux, and this device runs freebsd, so nothing was started there.");
});

test("cns run asks the device first, and starts nothing on a cns from before --broker or on Windows", async () => {
  const routes = [parseRoute("openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY")];
  const opener = () => { throw new Error("no key is opened before a request"); };
  const device = (info: { version: string; platform: NodeJS.Platform; features?: string[] }) => ({ info: async () => info as unknown as ShellInfo });
  await expect(startBroker(routes, opener, device({ version: "2.39.0", platform: "linux", features: ["hashFile"] }), "id", "box"))
    .rejects.toThrow("box runs cns 2.39.0, from before --broker, so nothing was started there. Update cns on box to 2.40.0 or later.");
  await expect(startBroker(routes, opener, device({ version: "2.40.0", platform: "win32", features: ["broker"] }), "id", "pc"))
    .rejects.toThrow("--broker needs a device on macOS or Linux, and pc runs Windows, so nothing was started there.");
  const home = await startBroker(routes, opener, device({ version: "2.40.0", platform: "linux", features: ["broker"] }), "id", "box");
  expect(home.alive).toBe(true);
  home.end();
});

describe("loopback-sender: who holds the other end of a loopback connection", () => {
  test("processTree: a process and its descendants, from a table of parents", () => {
    const table: [number, number][] = [[1, 0], [10, 1], [11, 10], [12, 11], [13, 10], [20, 1], [21, 20], [30, 30]];
    expect([...processTree(table, 10)].sort()).toEqual([10, 11, 12, 13]);
    expect([...processTree(table, 12)]).toEqual([12]);
    expect([...processTree(table, 99)]).toEqual([]);
    expect([...processTree(table, 30)]).toEqual([30]);
  });

  test("parsePs and statParent read ps and /proc/PID/stat", () => {
    expect(parsePs("    1     0\n  501     1\n  777   501\nbad line\n")).toEqual([[1, 0], [501, 1], [777, 501]]);
    expect(statParent("1234 (bash) S 1200 1234 1234 0 -1 4194560")).toBe(1200);
    expect(statParent("1234 (a ) b (c) R 77 1234 1234 0 -1")).toBe(77);
  });

  test("tcpInode finds the client end of a connection in /proc/net/tcp, on either byte order", () => {
    const table = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:C350 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0000000000000000 20 4 30 10 -1",
      "   1: 0100007F:D431 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1 0000000000000000 20 4 30 10 -1",
      "   2: 7F000001:1F90 7F000001:0050 01 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0000000000000000 20 4 30 10 -1",
    ].join("\n");
    expect(tcpInode(table, 0xd431, 0xc350, true)).toBe("4343");
    expect(tcpInode(table, 0xc350, 0xd431, true)).toBe("4242");
    expect(tcpInode(table, 8080, 80, false)).toBe("5555");
    expect(tcpInode(table, 8080, 80, true)).toBeUndefined();
  });

  test("lsofHolds finds the client end in lsof -F n", () => {
    const listed = "p501\nf5\nn127.0.0.1:52324->127.0.0.1:52323\np777\nf6\nn127.0.0.1:52323->127.0.0.1:52324\n";
    expect(lsofHolds(listed, 52324, 52323)).toBe(true);
    expect(lsofHolds(listed, 52323, 52324)).toBe(true);
    expect(lsofHolds("p501\nf5\nn127.0.0.1:52325->127.0.0.1:52323\n", 52324, 52323)).toBe(false);
  });

  test("on Linux, a connection is the run's when a process in its tree holds the socket; on other systems, never", async () => {
    // A /proc as Linux writes it: the run is 100 and its child 101; 200 is a process outside it.
    const proc = await mkdtemp(path.join(os.tmpdir(), "cns-proc-"));
    try {
      await mkdir(path.join(proc, "net"));
      const le = os.endianness() === "LE";
      const address = (port: number) => `${(le ? "0100007F" : "7F000001")}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
      await writeFile(path.join(proc, "net", "tcp"), [
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        `   0: ${address(40001)} ${address(50000)} 01 00000000:00000000 00:00000000 00000000  1000        0 9001 1`,
        `   1: ${address(40002)} ${address(50000)} 01 00000000:00000000 00:00000000 00000000  1000        0 9002 1`,
      ].join("\n"));
      for (const [pid, parent, socket] of [[1, 0, undefined], [100, 1, undefined], [101, 100, 9001], [200, 1, 9002]] as const) {
        await mkdir(path.join(proc, String(pid), "fd"), { recursive: true });
        await writeFile(path.join(proc, String(pid), "stat"), `${pid} (prog) S ${parent} ${pid} ${pid} 0 -1`);
        await symlink("/dev/null", path.join(proc, String(pid), "fd", "0"));
        if (socket) await symlink(`socket:[${socket}]`, path.join(proc, String(pid), "fd", "3"));
      }
      const linux = { platform: "linux" as const, proc };
      expect(await senderOutsideRun(100, { client: 40001, server: 50000 }, linux)).toBeUndefined();
      expect(await senderOutsideRun(100, { client: 40002, server: 50000 }, linux)).toBe("no process of the run holds it");
      expect(await senderOutsideRun(100, { client: 40003, server: 50000 }, linux)).toBe("the system lists no such connection");
      expect(await senderOutsideRun(300, { client: 40001, server: 50000 }, linux)).toBe("the run's command has ended");
      expect(await senderOutsideRun(100, { client: 40001, server: 50000 }, { platform: "win32" })).toBe("cns cannot tell on win32 which process connected");
    } finally { await rm(proc, { recursive: true, force: true }); }
  });
});
