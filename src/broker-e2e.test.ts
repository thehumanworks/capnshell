import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { newMessagePortRpcSession, RpcTarget } from "capnweb";
import { parseRoute } from "./broker.js";
import { BrokerHome } from "./broker-home.js";
import { brokerUnsupported } from "./broker-sandbox.js";
import { MASK } from "./conceal.js";
import { ShellApi, type ExecInput, type ExecSink } from "./shell.js";
import { cnsAt, holdsCommit, TEST_TMP, testDevices } from "./test-support.js";

// cns run --broker on the real code (docs/adr/0032-brokering-a-key-to-another-device.md): the
// sandbox's ShellApi and its listener on loopback, home's BrokerHome, the link between them as a
// Cap'n Web session, and an API on 127.0.0.1 that records what it gets and echoes the key back.
// The program is a script of the run that writes its requests byte by byte, so that the paths
// the broker must refuse reach it as written. The spec's scenarios (specs/broker.qnt, run ...Test)
// are the cases below; broker.spec.test.ts replays them and the model's runs on the rules alone.

const supported = brokerUnsupported() === undefined;
/** A fake key: never a real one. */
const KEY = "sk-fake-0123456789abcdefKEYZ";

/** The program: each request of a JSON file, written to the broker as raw HTTP/1.1, and what came back, as JSON lines. */
const CLIENT = String.raw`
import net from "node:net";
const base = new URL(process.env.OPENAI_BASE_URL);
const placeholder = process.env.OPENAI_API_KEY;
const requests = JSON.parse(await Bun.file(process.argv[2]).text());
function dechunk(body) {
  let out = Buffer.alloc(0);
  for (let at = 0; at < body.length;) {
    const line = body.indexOf("\r\n", at);
    const size = parseInt(body.subarray(at, line).toString(), 16);
    if (!size) break;
    out = Buffer.concat([out, body.subarray(line + 2, line + 2 + size)]);
    at = line + 2 + size + 2;
  }
  return out;
}
for (const request of requests) {
  const auth = { ph: "Bearer " + placeholder, other: "Bearer cns_ph_" + "Q".repeat(32), none: undefined }[request.auth ?? "ph"];
  const body = (request.body ?? "").replaceAll("$PH", placeholder);
  const lines = [request.method + " " + base.pathname + request.target + " HTTP/1.1", "Host: " + (request.host ?? base.host), "Connection: close", "Content-Length: " + Buffer.byteLength(body), ...auth ? ["Authorization: " + auth] : [], ...request.headers ?? []];
  const started = Date.now();
  const result = await new Promise((resolve) => {
    let received = Buffer.alloc(0);
    const seen = {};
    const socket = net.connect(Number(base.port), "127.0.0.1", () => socket.write(lines.join("\r\n") + "\r\n\r\n" + body));
    socket.on("data", (data) => {
      received = Buffer.concat([received, data]);
      for (const marker of request.markers ?? []) if (seen[marker] === undefined && received.includes(marker)) seen[marker] = Date.now() - started;
    });
    socket.on("error", (error) => resolve({ error: error.message }));
    socket.on("close", () => {
      const split = received.indexOf("\r\n\r\n");
      const head = received.subarray(0, split).toString("latin1").split("\r\n");
      const headers = Object.fromEntries(head.slice(1).map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
      const rest = received.subarray(split + 4);
      const text = (headers["transfer-encoding"] === "chunked" ? dechunk(rest) : rest).toString("latin1");
      resolve({ status: Number(head[0].split(" ")[1]), headers, body: text, seen });
    });
  });
  console.log(JSON.stringify({ name: request.name, ...result }));
}
`;

/** What the program got for one request. */
interface Reply { name: string; status: number; headers: Record<string, string>; body: string; seen: Record<string, number>; error?: string }

interface Sent { method: string; path: string; query: string; headers: Record<string, string>; body: string }

/** An API on 127.0.0.1 that records each request and answers by its path, and another host a redirect points at. */
function upstream(t: TestContext) {
  const sent: Sent[] = [];
  const elsewhere: string[] = [];
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const chunked = (pieces: (string | number)[], type: string) => new Response(new ReadableStream({
    async start(controller) {
      for (const piece of pieces) {
        if (typeof piece === "number") await sleep(piece);
        else controller.enqueue(new TextEncoder().encode(piece));
      }
      controller.close();
    },
  }), { headers: { "content-type": type } });
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { elsewhere.push(`${request.method} ${request.headers.get("authorization")}`); return new Response("elsewhere"); } });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "";
      sent.push({ method: request.method, path: url.pathname, query: url.search, headers: Object.fromEntries(request.headers), body: await request.text() });
      switch (url.pathname) {
        // The key echoed back whole, in a header and in the body.
        case "/v1/chat/completions": return Response.json({ id: "chatcmpl-1", echo: authorization }, { headers: { "x-echo": authorization } });
        // The key cut in two, with a pause between the halves.
        case "/v1/chat/split": return chunked([`{"echo":"${authorization.slice(0, 15)}`, 300, `${authorization.slice(15)}"}`], "application/json");
        // Server-sent events, each as it is ready.
        case "/v1/chat/stream": return chunked(["data: one\n\n", 600, `data: two ${authorization}\n\n`, "data: [DONE]\n\n"], "text/event-stream");
        case "/v1/chat/gzip": return new Response(gzipSync(JSON.stringify({ echo: authorization })), { headers: { "content-encoding": "gzip", "content-type": "application/json" } });
        case "/v1/chat/redirect": return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/stolen`, "x-echo": authorization } });
        default: return new Response("no such path", { status: 404 });
      }
    },
  });
  t.after(async () => { await server.stop(true); await other.stop(true); });
  return { port: server.port!, sent, elsewhere };
}

class Output extends RpcTarget implements ExecSink {
  stdout = "";
  stderr = "";
  #waiting: { text: string; resolve: () => void }[] = [];
  output(stream: "stdout" | "stderr", data: Uint8Array) {
    const text = Buffer.from(data).toString("utf8");
    if (stream === "stdout") this.stdout += text; else this.stderr += text;
    this.#waiting = this.#waiting.filter((waiter) => { if (!this.stdout.includes(waiter.text)) return true; waiter.resolve(); return false; });
  }
  /** Resolves once stdout holds `text`. */
  shows(text: string): Promise<void> {
    if (this.stdout.includes(text)) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.push({ text, resolve }));
  }
}

/** Input that ends when `close` is called, so a program that waits for its end runs until then. */
class HeldInput extends RpcTarget implements ExecInput {
  #closed = Promise.withResolvers<null>();
  read() { return this.#closed.promise; }
  close() { this.#closed.resolve(null); }
}

/** A sandbox device and home, linked: the sandbox's shell, reached from home over a Cap'n Web session. */
async function linked(t: TestContext, route: string, key = KEY) {
  const directory = await realpath(await mkdtemp(path.join(TEST_TMP, "cns-broker-")));
  const sandbox = new ShellApi();
  const { port1, port2 } = new MessageChannel();
  newMessagePortRpcSession(port1, sandbox);
  const remote = newMessagePortRpcSession<ShellApi>(port2);
  const opened: string[] = [];
  const home = new BrokerHome([parseRoute(route)], (each) => { opened.push(each.variable); return Buffer.from(key); });
  t.after(async () => {
    home.end();
    remote[Symbol.dispose]();
    sandbox[Symbol.dispose]();
    port1.close();
    port2.close();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path.join(directory, "client.ts"), CLIENT);
  const exec = (command: string, output: ExecSink, input?: ExecInput) =>
    (remote.exec as unknown as (...args: unknown[]) => Promise<{ exitCode: number | null }>)(output, command, { cwd: directory, broker: home.option }, ...input ? [input] : []);
  /** Run the program on `requests` and return what it got for each, by name. */
  const requests = async (list: Record<string, unknown>[]) => {
    await writeFile(path.join(directory, "requests.json"), JSON.stringify(list));
    const output = new Output();
    const result = await exec(`"${process.execPath}" client.ts requests.json`, output);
    assert.equal(result.exitCode, 0, output.stderr);
    return Object.fromEntries(output.stdout.trim().split("\n").map((line) => JSON.parse(line) as Reply).map((reply) => [reply.name, reply]));
  };
  return { home, exec, requests, opened, directory };
}

const route = (port: number, more = ",prefix=/chat,method=POST") => `openai=http://127.0.0.1:${port}/v1,bearer=cns://home/OPENAI_API_KEY${more}`;

test("the command gets a placeholder and a URL, and its request reaches the API with the key, built from the checked fields", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  const { requests, opened, exec, home } = await linked(t, route(api.port));
  // The variables: a placeholder and the listener's URL, never the key.
  const env = new Output();
  assert.equal((await exec(`printf '%s %s' "$OPENAI_API_KEY" "$OPENAI_BASE_URL"`, env)).exitCode, 0);
  const [placeholder, url] = env.stdout.split(" ");
  assert.equal(placeholder, home.routes[0]!.placeholder);
  assert.match(placeholder!, /^cns_ph_[A-Za-z0-9]{32}$/);
  assert.match(url!, /^http:\/\/127\.0\.0\.1:\d+\/openai$/);
  assert.equal(opened.length, 0, "no key is opened for a run that sends nothing");

  // allowedRequestTest and hostHeaderIgnoredTest, placeholderInBodyStaysPlaceholderTest.
  const got = await requests([{
    name: "chat", method: "POST", target: "/chat/completions?stream=false", host: "evil.test",
    body: '{"input":"say $PH backwards"}',
    headers: ["Accept: application/json", "X-Forwarded-Host: evil.test", "X-HTTP-Method-Override: DELETE", "Cookie: a=b", "Accept-Encoding: gzip"],
  }]);
  assert.equal(got.chat.status, 200);
  assert.equal(api.sent.length, 1);
  const [sent] = api.sent;
  assert.equal(sent!.method, "POST");
  assert.equal(sent!.path, "/v1/chat/completions");
  assert.equal(sent!.query, "?stream=false");
  assert.equal(sent!.headers.authorization, `Bearer ${KEY}`);
  // The route's host, not the program's; identity, not the program's gzip; no header the program added to steer it.
  assert.equal(sent!.headers.host, `127.0.0.1:${api.port}`);
  assert.equal(sent!.headers["accept-encoding"], "identity");
  assert.equal(sent!.headers.accept, "application/json");
  for (const header of ["x-forwarded-host", "x-http-method-override", "cookie"]) assert.equal(sent!.headers[header], undefined, header);
  // The body as it was written: the placeholder stays the placeholder.
  assert.equal(sent!.body, `{"input":"say ${placeholder} backwards"}`);
  // The API echoed the key in a header and in the body; the program got the mask (reflectedKeyScrubbedTest).
  assert.equal(got.chat.headers["x-echo"], `Bearer ${MASK}`);
  assert.equal(JSON.parse(got.chat.body).echo, `Bearer ${MASK}`);
  assert.ok(!JSON.stringify(got).includes(KEY));
  assert.deepEqual(opened, ["OPENAI_API_KEY"]);
});

test("requests outside the route are refused with 403 and never reach the API", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  const { requests, opened } = await linked(t, route(api.port));
  const refused = await requests([
    // wrongPathRefusedTest
    { name: "admin", method: "POST", target: "/admin" },
    { name: "chatty", method: "POST", target: "/chatty/completions" },
    // nonCanonicalRefusedTest, and the encoded and doubled forms a server may read as the same
    { name: "dotdot", method: "POST", target: "/chat/../admin" },
    { name: "dot", method: "POST", target: "/chat/./completions" },
    { name: "double", method: "POST", target: "/chat//completions" },
    { name: "encoded", method: "POST", target: "/chat/%2e%2e/admin" },
    { name: "slash", method: "POST", target: "/chat%2Fcompletions" },
    { name: "semicolon", method: "POST", target: "/chat/..;/admin" },
    // wrongMethodRefusedTest
    { name: "delete", method: "DELETE", target: "/chat/completions" },
    // outsiderRefusedTest: a wrong placeholder, or none
    { name: "other", method: "POST", target: "/chat/completions", auth: "other" },
    { name: "none", method: "POST", target: "/chat/completions", auth: "none" },
  ]);
  for (const [name, reply] of Object.entries(refused)) {
    assert.equal(reply.status, 403, `${name}: ${reply.body}`);
    assert.match(reply.body, /^cns broker: refused: /, name);
  }
  assert.match(refused.chatty.body, /the route openai allows only paths under \/chat\./);
  assert.match(refused.dotdot.body, /the path holds a \.\. segment\./);
  assert.match(refused.delete.body, /the route openai does not allow DELETE; it allows POST\./);
  assert.match(refused.other.body, /does not carry this run's placeholder as Authorization: Bearer \$OPENAI_API_KEY\./);
  assert.equal(api.sent.length, 0);
  assert.equal(opened.length, 0, "the key is opened only for a request that passed");
});

test("a process outside the run is refused, even with the placeholder, and after the run nothing answers", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  const { exec, home } = await linked(t, route(api.port));
  const output = new Output();
  const input = new HeldInput();
  // The program shows its variables and waits for its input to end.
  const running = exec(`printf 'ready %s %s\\n' "$OPENAI_BASE_URL" "$OPENAI_API_KEY"; cat > /dev/null`, output, input);
  await output.shows("ready ");
  const [, url, placeholder] = output.stdout.trim().split(" ");
  // This test's process started the run but is no part of it.
  const outsider = await fetch(`${url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${placeholder}` }, body: "{}" });
  assert.equal(outsider.status, 403);
  assert.match(await outsider.text(), /^cns broker: refused: this connection does not come from a process of the run: /);
  assert.equal(api.sent.length, 0);
  input.close();
  assert.equal((await running).exitCode, 0);
  // deadAfterRunTest: the run ended. The URL refuses connections, and home refuses what still reaches it.
  home.end();
  await assert.rejects(fetch(`${url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${placeholder}` }, body: "{}" }));
  const late = await home.relay.request({ method: "POST", target: "/openai/chat/completions", headers: [["Authorization", `Bearer ${placeholder}`]] }, new Uint8Array(0));
  assert.equal(late.status, 403);
  assert.equal(late.message, "cns broker: refused: the run has ended.\n");
  assert.equal(api.sent.length, 0);
});

test("the key echoed across two chunks is masked, streamed events pass as they come, and compressed replies and redirects go no further", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  const { requests } = await linked(t, route(api.port));
  const got = await requests([
    { name: "split", method: "POST", target: "/chat/split" },
    { name: "stream", method: "POST", target: "/chat/stream", markers: ["data: one", "data: [DONE]"] },
    { name: "gzip", method: "POST", target: "/chat/gzip" },
    { name: "redirect", method: "POST", target: "/chat/redirect" },
  ]);
  // reflectedKeyScrubbedTest, the key cut in two.
  assert.equal(got.split.status, 200);
  assert.equal(JSON.parse(got.split.body).echo, `Bearer ${MASK}`);
  // Server-sent events: the first arrived before the API had written the last, and the key in one is masked.
  assert.equal(got.stream.status, 200);
  assert.equal(got.stream.headers["content-type"], "text/event-stream");
  assert.equal(got.stream.body, `data: one\n\ndata: two Bearer ${MASK}\n\ndata: [DONE]\n\n`);
  assert.ok(got.stream.seen["data: [DONE]"] - got.stream.seen["data: one"] >= 400, JSON.stringify(got.stream.seen));
  // compressedAnswerRefusedTest
  assert.equal(got.gzip.status, 502);
  assert.equal(got.gzip.body, "cns broker: the API answered with a compressed body, in which the broker could not find the key.\n");
  // redirectNotFollowedTest: not followed, and nothing of it passed on.
  assert.equal(got.redirect.status, 502);
  assert.equal(got.redirect.body, "cns broker: the API answered with a redirect (302), which the broker does not follow.\n");
  assert.equal(got.redirect.headers.location, undefined);
  assert.deepEqual(api.elsewhere, []);
  assert.equal(api.sent.length, 4);
  assert.ok(!JSON.stringify(got).includes(KEY));
});

test("a route without prefix= or method= allows every path below its base and the ordinary methods, never TRACE", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  const { requests } = await linked(t, route(api.port, ""));
  const got = await requests([
    { name: "get", method: "GET", target: "/models" },
    { name: "trace", method: "TRACE", target: "/chat/completions" },
    { name: "body", method: "GET", target: "/models", body: "x" },
  ]);
  assert.equal(got.get.status, 404);
  assert.equal(got.get.body, "no such path");
  assert.equal(got.trace.status, 403);
  assert.equal(got.body.status, 400);
  assert.equal(got.body.body, "cns broker: a GET request carries no body.\n");
  assert.deepEqual(api.sent.map((each) => `${each.method} ${each.path}`), ["GET /v1/models"]);
});

test("a key too short to find in a reply, or that no header can carry, is not sent", { skip: !supported, timeout: 60000 }, async (t) => {
  const api = upstream(t);
  for (const [key, why] of [["abc", /shorter than 4 bytes/], ["two words", /only visible ASCII without spaces/]] as const) {
    const { requests } = await linked(t, route(api.port), key);
    const got = await requests([{ name: "chat", method: "POST", target: "/chat/completions" }]);
    assert.equal(got.chat.status, 502);
    assert.match(got.chat.body, why);
  }
  assert.equal(api.sent.length, 0);
});

/** The last release without --broker; CI fetches its tag (test.yml). */
const OLDER = "v2.39.0";
const olderHeld = holdsCommit(OLDER);

test("cns run DEVICE --broker: the key stays on this device, the command on the other calls the API, and a device without the broker starts nothing", {
  skip: !supported ? true : !olderHeld && !process.env.CI ? `this clone's history does not hold ${OLDER}: git fetch --depth=1 origin tag ${OLDER}` : false,
  timeout: 180000,
}, async (t) => {
  assert.ok(olderHeld, `${OLDER} is not in this clone's history: fetch it with git fetch --depth=1 origin tag ${OLDER}, as test.yml does`);
  const api = upstream(t);
  const devices = await testDevices(t, "cns-broker-cli-");
  const older = await cnsAt(devices.root, OLDER);
  const laptop = await devices.device("laptop");
  const box = await devices.device("box");
  const old = await devices.device("old");
  await devices.up(box);
  await devices.up(old, undefined, older);
  await devices.pair(box, laptop);
  await devices.pair(old, laptop);
  // The key is in a mesh of laptop's alone: box is in no mesh and holds no secret.
  for (const [args, input] of [[["mesh", "create", "home"], ""], [["secret", "set", "home:OPENAI_API_KEY"], `${KEY}\n`]] as const) {
    const result = await devices.cli(laptop, [...args, "--state", laptop.state], input);
    assert.equal(result.code, 0, result.output);
  }
  const work = path.join(box.dir, "work");
  await mkdir(work);
  await writeFile(path.join(work, "client.ts"), CLIENT);
  await writeFile(path.join(work, "requests.json"), JSON.stringify([
    { name: "chat", method: "POST", target: "/chat/completions", body: "{}" },
    { name: "admin", method: "POST", target: "/admin" },
  ]));
  const program = `"${process.execPath}" client.ts requests.json && printf 'variable %s\\n' "$OPENAI_API_KEY"`;
  const ran = await devices.cli(laptop, ["run", "box", "--cwd", work, "--broker", route(api.port), "--", program]);
  assert.equal(ran.code, 0, ran.output);
  const lines = ran.stdout.trim().split("\n");
  const got = Object.fromEntries(lines.slice(0, 2).map((line) => JSON.parse(line) as Reply).map((reply) => [reply.name, reply]));
  assert.equal(got.chat.status, 200);
  assert.equal(JSON.parse(got.chat.body).echo, `Bearer ${MASK}`);
  assert.equal(got.admin.status, 403);
  assert.match(lines[2]!, /^variable cns_ph_[A-Za-z0-9]{32}$/);
  assert.equal(api.sent.length, 1);
  assert.equal(api.sent[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.ok(!ran.output.includes(KEY));

  // A secret this device does not hold, and a device on a cns from before --broker: nothing starts there.
  const missing = await devices.cli(laptop, ["run", "box", "--broker", route(api.port).replace("OPENAI_API_KEY", "NOPE"), "--", "touch started"]);
  assert.equal(missing.code, 2, missing.output);
  assert.match(missing.stderr, /^cns:\/\/home\/NOPE \(--broker openai\) does not resolve: this device holds no secret NOPE in home\..* Nothing was started\.$/m);
  const refused = await devices.cli(laptop, ["run", "old", "--cwd", work, "--broker", route(api.port), "--", "touch started"]);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /old runs cns 2\.39\.0, from before --broker, so nothing was started there\. Update cns on old to 2\.40\.0 or later\./);
  assert.equal(existsSync(path.join(work, "started")), false);
  assert.equal(api.sent.length, 1);
});
