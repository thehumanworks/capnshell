import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import sodium from "libsodium-wrappers-sumo";
import { closeSocket, openSocket } from "./connect.js";
import {
  b64, calculateGenerator, channelId, codePassword, hostCode, inviteForCode, PairingCodeError, parseCode, sampleScalar, scalarMult, scalarMultVfy, sessionKeys, type PairingCode,
} from "./pairing-code.js";
import { createInvite } from "./pairing.js";
import { roomEndpoint } from "./relay-hub.js";
import { startRelay } from "./relay-server.js";
import { offerSecret, packSecret, receiveSecret, unpackSecret, type OfferEnd } from "./send-code.js";
import { unusedPort } from "./test-support.js";
import { WORDS } from "./words.js";

// The rules' scenarios (specs/send.qnt) on the real exchange, through a relay of the test's own.
// Values are fake, and no test prints one.

async function withRelay(t: test.TestContext) {
  const port = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port });
  t.after(() => relay.stop());
  return { url: `ws://127.0.0.1:${port}`, relay };
}

/** A fake value with bytes no text holds, and the copy to compare with, as the offer wipes the one it takes. */
function fakeValue(): { value: Uint8Array; copy: Buffer } {
  const value = Uint8Array.from([0x00, 0xff, 0xfe, ...Buffer.from("fake-npm-token\n"), 0x00]);
  return { value, copy: Buffer.from(value) };
}

/** An offer of the fake value, recording each failed try and the value it was given. */
async function offer(relay: string, expiresInMs = 60_000) {
  const { value, copy } = fakeValue();
  const failures: string[] = [];
  const offered = await offerSecret(relay, "FAKE_TOKEN", value, {
    expiresAt: Date.now() + expiresInMs,
    events: { failed: (kind, failed) => failures.push(`${kind} ${failed}`) },
  });
  return { ...offered, value, copy, failures, words: parseCode(offered.code, "secret") };
}

const wiped = (value: Uint8Array) => value.every((byte) => byte === 0);
const otherWord = (code: PairingCode) => WORDS.find((word) => !code.words.includes(word))!;
const failsWith = (code: PairingCodeError["code"], pattern?: RegExp) => (error: unknown) =>
  error instanceof PairingCodeError && error.code === code && (!pattern || pattern.test(error.message));

/**
 * A receiver that speaks the room's protocol by hand, to do what cns never does: leave in the
 * middle, send garbage, or reply and leave before the answer.
 */
async function handGuest(relay: string, code: PairingCode) {
  await sodium.ready;
  const socket = await openSocket(roomEndpoint(relay, code.room), AbortSignal.timeout(5_000));
  const queue: string[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  socket.addEventListener("message", (event) => { queue.push(String((event as MessageEvent).data)); wake?.(); });
  socket.addEventListener("close", () => { closed = true; wake?.(); });
  const next = async (): Promise<Record<string, string> | undefined> => {
    while (!queue.length && !closed) await new Promise<void>((resolve) => { wake = resolve; });
    const text = queue.shift();
    return text === undefined ? undefined : JSON.parse(text) as Record<string, string>;
  };
  const hello = (await next())!;
  assert.equal(hello.use, "secret");
  const sid = Buffer.from(hello.sid!, "base64url");
  const theirs = Buffer.from(hello.y!, "base64url");
  /** The reply that proves the code, and the keys it gives. */
  const prove = () => {
    const scalar = sampleScalar();
    const share = scalarMult(scalar, calculateGenerator(codePassword(code.words), channelId("secret", relay, code.room), sid));
    const keys = sessionKeys("secret", sid, scalarMultVfy(scalar, theirs)!, theirs, share);
    return { keys, reply: JSON.stringify({ t: "reply", y: b64(share), tag: b64(keys.guestTag) }) };
  };
  return {
    send: (text: string) => socket.send(text),
    leave: () => closeSocket(socket, "Leaving"),
    next,
    prove,
    /** Prove the code, open the answer, and say it arrived, as cns secret receive does. */
    async take() {
      const { keys, reply } = prove();
      socket.send(reply);
      const answer = (await next())!;
      const opened = sodium.crypto_secretbox_open_easy(Buffer.from(answer.box!, "base64url"), Buffer.from(answer.nonce!, "base64url"), keys.boxKey);
      socket.send(JSON.stringify({ t: "got" }));
      closeSocket(socket, "Done");
      return unpackSecret(opened);
    },
  };
}

test("the payload carries the name and any bytes, and nothing else is read as a secret", () => {
  const { value, copy } = fakeValue();
  const payload = packSecret("FAKE_TOKEN", value);
  const { name, value: unpacked } = unpackSecret(payload);
  assert.equal(name, "FAKE_TOKEN");
  assert.deepEqual(Buffer.from(unpacked), copy);
  // A copy: wiping the payload leaves the value whole.
  payload.fill(0);
  assert.deepEqual(Buffer.from(unpacked), copy);
  assert.throws(() => packSecret("not a name", value), /is not a secret's name/);
  assert.throws(() => unpackSecret(Uint8Array.from([2, 1, 65, 1])), /a form this cns cannot read/);
  assert.throws(() => unpackSecret(Uint8Array.from([1, 3, 65, 66, 67])), /not a secret/);
  assert.throws(() => unpackSecret(Uint8Array.from([1, 3, 48, 66, 67, 1])), /not a secret/);
});

test("happyPathTest: a machine that types the code gets the value once, and the sender wipes it as it leaves", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  assert.match(offered.code, /^1-[a-z]+-[a-z]+-[a-z]+$/);
  const got = await receiveSecret(url, offered.words);
  assert.equal(got.name, "FAKE_TOKEN");
  assert.deepEqual(Buffer.from(got.value), offered.copy);
  assert.deepEqual(await offered.ended, { status: "spent", failed: 0, confirmed: true } satisfies OfferEnd);
  assert.ok(wiped(offered.value));
  // Spent: the code reaches nothing now.
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown", /No device is showing code .*Run cns secret send on the other device for a new code\./));
});

test("wrongCodeThreeTimesTest: three wrong codes end the offer, and then the right one reaches nothing", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  const wrong = { room: offered.words.room, words: [offered.words.words[0]!, otherWord(offered.words), offered.words.words[2]!] };
  await assert.rejects(receiveSecret(url, wrong), failsWith("wrong", /\(2 tries left\)/));
  await assert.rejects(receiveSecret(url, wrong), failsWith("wrong", /\(1 try left\)/));
  await assert.rejects(receiveSecret(url, wrong), failsWith("wrong", /that was its last try\. Run cns secret send/));
  assert.deepEqual(offered.failures, ["wrong 1", "wrong 2", "wrong 3"]);
  assert.deepEqual(await offered.ended, { status: "strikes", failed: 3 } satisfies OfferEnd);
  assert.ok(wiped(offered.value));
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
});

test("garbledThreeTimesTest: an exchange cut off, garbage and an invalid point each count, and three end the offer", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  // Leaves after the hello, without replying.
  (await handGuest(url, offered.words)).leave();
  // Garbage for a reply: it is told the try failed.
  const garbage = await handGuest(url, offered.words);
  garbage.send(JSON.stringify({ t: "nonsense" }));
  assert.deepEqual(await garbage.next(), { t: "wrong", left: 1 });
  // A reply whose point is not one.
  const invalid = await handGuest(url, offered.words);
  invalid.send(JSON.stringify({ t: "reply", y: b64(new Uint8Array(32)), tag: b64(new Uint8Array(64)) }));
  assert.deepEqual(await invalid.next(), { t: "wrong", left: 0 });
  assert.deepEqual(await offered.ended, { status: "strikes", failed: 3 } satisfies OfferEnd);
  assert.deepEqual(offered.failures, ["garbled 1", "garbled 2", "garbled 3"]);
  assert.ok(wiped(offered.value));
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
});

test("mixedFailuresTest: a wrong code and a garbled exchange count together, and the right code still works before the third", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  await assert.rejects(receiveSecret(url, { room: offered.words.room, words: [otherWord(offered.words), ...offered.words.words.slice(1)] }), failsWith("wrong"));
  const garbage = await handGuest(url, offered.words);
  garbage.send("{");
  assert.deepEqual(await garbage.next(), { t: "wrong", left: 1 });
  const got = await receiveSecret(url, offered.words);
  assert.deepEqual(Buffer.from(got.value), offered.copy);
  assert.deepEqual(await offered.ended, { status: "spent", failed: 2, confirmed: true } satisfies OfferEnd);
  assert.deepEqual(offered.failures, ["wrong 1", "garbled 2"]);
});

test("a transfer cut before the value left counts as a try, and the same code works after it", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  // Cut after the hello: in cns the right code and the send are one step, so the cut comes before the proof.
  const cut = await handGuest(url, offered.words);
  cut.leave();
  const got = await receiveSecret(url, offered.words);
  assert.deepEqual(Buffer.from(got.value), offered.copy);
  assert.deepEqual(await offered.ended, { status: "spent", failed: 1, confirmed: true } satisfies OfferEnd);
});

test("lostMessageTest: a transfer cut after the value left spends the code, and the receiver had nothing", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  // The right reply, then gone before the answer: the value leaves into nothing.
  const cut = await handGuest(url, offered.words);
  cut.send(cut.prove().reply);
  cut.leave();
  assert.deepEqual(await offered.ended, { status: "spent", failed: 0, confirmed: false } satisfies OfferEnd);
  assert.ok(wiped(offered.value));
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
});

test("raceTest: a second receiver is told the code is in use while the first exchanges it, and gets nothing after", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  const first = await handGuest(url, offered.words);
  await assert.rejects(receiveSecret(url, offered.words), failsWith("busy", /Another device is using this code right now/));
  const got = await first.take();
  assert.deepEqual([got.name, Buffer.from(got.value)], ["FAKE_TOKEN", offered.copy]);
  assert.deepEqual(await offered.ended, { status: "spent", failed: 0, confirmed: true } satisfies OfferEnd);
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
});

test("expiryTest: the offer ends when it expires, wipes the value, and its code reaches nothing", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url, 300);
  assert.deepEqual(await offered.ended, { status: "expired", failed: 0 } satisfies OfferEnd);
  assert.ok(wiped(offered.value));
  await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
});

test("revokeTest and exitTest: the sender ending the offer, or its process stopping, wipes the value and closes the code", async (t) => {
  const { url } = await withRelay(t);
  for (const [how, status] of [["revoke", "revoked"], ["exit", "gone"]] as const) {
    const offered = await offer(url);
    offered.stop(how);
    assert.deepEqual(await offered.ended, { status, failed: 0 } satisfies OfferEnd);
    assert.ok(wiped(offered.value));
    await assert.rejects(receiveSecret(url, offered.words), failsWith("unknown"));
  }
});

test("losing the relay ends the offer and wipes the value", async (t) => {
  const { url, relay } = await withRelay(t);
  const offered = await offer(url);
  await relay.stop();
  const end = await offered.ended;
  assert.equal(end.status, "revoked");
  assert.equal(typeof end.lost, "string");
  assert.ok(wiped(offered.value));
});

test("a secret's code typed where a pairing code goes stops there, as a failed try; a pairing code typed into receive costs nothing", async (t) => {
  const { url } = await withRelay(t);
  const offered = await offer(url);
  await assert.rejects(inviteForCode(url, parseCode(offered.code)), failsWith("mismatch", new RegExp(`Code ${offered.code} hands over a secret\\. Type it with cns secret receive ${offered.code} instead\\.`)));
  const invite = createInvite(Buffer.alloc(32, 7).toString("base64url"), ["ws://192.0.2.1:47381"], 60_000, os.hostname().split(".")[0]?.replace(/[^a-zA-Z0-9_-]/g, "") || "studio").text;
  const wrongs: number[] = [];
  const pairing = await hostCode(url, invite, { wrong: (tries) => wrongs.push(tries) });
  await assert.rejects(receiveSecret(url, parseCode(pairing.code, "secret")), failsWith("mismatch", /is a pairing code\. Type it with cns pair/));
  assert.deepEqual(wrongs, []);
  assert.equal(await inviteForCode(url, parseCode(pairing.code)), invite);
  // The secret's code still works, one try down.
  assert.deepEqual(Buffer.from((await receiveSecret(url, offered.words)).value), offered.copy);
  assert.deepEqual(await offered.ended, { status: "spent", failed: 1, confirmed: true } satisfies OfferEnd);
  assert.deepEqual(offered.failures, ["garbled 1"]);
});
