import assert from "node:assert/strict";
import test from "node:test";
import { methodReply, readGreeting, readRequest, REPLY, requestReply } from "./socks.js";

const bytes = (...parts: Array<number | string>) => Uint8Array.from(parts.flatMap((part) => typeof part === "string" ? [...part].map((character) => character.charCodeAt(0)) : [part]));

test("a greeting offers methods: no authentication is answered 0, anything else 255, and SOCKS4 is closed", () => {
  assert.equal(readGreeting(bytes()), "more");
  assert.equal(readGreeting(bytes(5)), "more");
  assert.equal(readGreeting(bytes(5, 2, 0)), "more");
  assert.deepEqual(readGreeting(bytes(5, 1, 0)), { length: 3, noAuthentication: true });
  assert.deepEqual(readGreeting(bytes(5, 3, 2, 1, 0, 0x99)), { length: 5, noAuthentication: true });
  assert.deepEqual(readGreeting(bytes(5, 1, 2)), { length: 3, noAuthentication: false });
  assert.deepEqual(readGreeting(bytes(5, 0)), { length: 2, noAuthentication: false });
  // SOCKS4 and SOCKS4a start with 4; an HTTP request with a letter.
  assert.equal(readGreeting(bytes(4, 1, 0, 80, 10, 0, 0, 5, 0)), "close");
  assert.equal(readGreeting(bytes("GET / HTTP/1.1\r\n")), "close");
  assert.deepEqual([...methodReply(true)], [5, 0]);
  assert.deepEqual([...methodReply(false)], [5, 0xff]);
});

test("a CONNECT request names an IPv4 address, a name or an IPv6 address, and a port", () => {
  assert.deepEqual(readRequest(bytes(5, 1, 0, 1, 10, 0, 0, 5, 0, 80)), { length: 10, host: "10.0.0.5", port: 80 });
  assert.deepEqual(readRequest(bytes(5, 1, 0, 3, 7, "nas.lan", 0x13, 0x88)), { length: 14, host: "nas.lan", port: 5000 });
  const six = bytes(5, 1, 0, 4, 0xfd, 0x3c, 0x09, 0xa1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x01, 0xbb);
  assert.deepEqual(readRequest(six), { length: 22, host: "fd3c:9a1::1", port: 443 });
  // Bytes after the request are the connection's own.
  assert.deepEqual(readRequest(bytes(5, 1, 0, 1, 192, 168, 1, 1, 0, 80, "GET /")), { length: 10, host: "192.168.1.1", port: 80 });
  // A name's bytes come as they are, for the device to check.
  assert.deepEqual(readRequest(bytes(5, 1, 0, 3, 3, 0xe9, 0x00, 0x2f, 0, 1)), { length: 10, host: "é\u0000/", port: 1 });
});

test("a request is read once it is whole, from any split", () => {
  for (const whole of [bytes(5, 1, 0, 3, 7, "nas.lan", 0x13, 0x88), bytes(5, 1, 0, 1, 10, 0, 0, 5, 0, 80)]) {
    for (let cut = 0; cut < whole.length; cut++) assert.equal(readRequest(whole.subarray(0, cut)), "more", `cut at ${cut}`);
    assert.equal(typeof readRequest(whole), "object");
  }
});

test("BIND and UDP ASSOCIATE get reply 7, another address type 8, and what is not SOCKS5 is closed", () => {
  assert.deepEqual(readRequest(bytes(5, 2, 0, 1, 10, 0, 0, 5, 0, 80)), { reply: REPLY.unsupportedCommand });
  assert.deepEqual(readRequest(bytes(5, 3, 0, 1, 0, 0, 0, 0, 0, 0)), { reply: REPLY.unsupportedCommand });
  assert.deepEqual(readRequest(bytes(5, 1, 0, 9, 1, 2)), { reply: REPLY.unsupportedAddress });
  assert.equal(readRequest(bytes(4, 1, 0, 80)), "close");
  assert.equal(readRequest(bytes(5, 1, 0, 3, 0, 0, 80)), "close");
  assert.deepEqual([...requestReply(REPLY.ok)], [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...requestReply(REPLY.notAllowed)], [5, 2, 0, 1, 0, 0, 0, 0, 0, 0]);
});
