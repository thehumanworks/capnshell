import { randomBytes } from "node:crypto";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import {
  BODY_CHUNK_BYTES, bodyFault, brokerAdmits, endRun, keyFault, keyPatterns, MAX_BODY_BYTES, PLACEHOLDER_PREFIX, replyFault, replyHeaders, startRun, upstreamRequest, wireRoutes,
  type BodySource, type BrokerReply, type BrokerRoute, type BrokerRun, type RunRoute, type WireRoute,
} from "./broker.js";
import { concealAll, Concealer, MIN_CONCEALED_BYTES, type Patterns } from "./conceal.js";
import { errorMessage } from "./errors.js";

/**
 * The broker on the device that holds the key, home (docs/adr/0032-brokering-a-key-to-another-device.md):
 * what the sandbox's listener calls for each request of the run, over the link the command came
 * on. Each request is checked by the rules of broker.ts before the key is opened; the API's reply
 * comes back with the key masked, as it arrives.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A placeholder for one run: cns_ph_ and 32 random letters and digits, about 190 bits. */
export function newPlaceholder(): string {
  let text = PLACEHOLDER_PREFIX;
  while (text.length < PLACEHOLDER_PREFIX.length + 32) {
    // 248 is 4 × 62: bytes below it pick a letter without bias.
    for (const byte of randomBytes(48)) if (byte < 248 && text.length < PLACEHOLDER_PREFIX.length + 32) text += ALPHABET[byte % ALPHABET.length];
  }
  return text;
}

/** What a request's line and headers must look like: the sandbox's device sends them, and is not trusted with the key. */
const headSchema = z.strictObject({
  method: z.string().regex(/^[A-Z]{1,16}$/),
  target: z.string().min(1).max(8192),
  headers: z.array(z.tuple([z.string().min(1).max(256), z.string().max(16 * 1024)])).max(128),
});
const isChunk = (value: unknown): value is Uint8Array => value instanceof Uint8Array && value.byteLength <= BODY_CHUNK_BYTES;
const isStub = (value: unknown) => value !== null && (typeof value === "object" || typeof value === "function");

/** A reply that holds only the broker's own message, as plain text. */
const answer = (status: number, message: string): BrokerReply =>
  ({ status, headers: [["content-type", "text/plain; charset=utf-8"]], message: `cns broker: ${message}\n` });

/**
 * The API's reply body, as the sandbox reads it: each chunk through the filter that masks the
 * key, which holds back the end of a chunk that could be the start of the key until the next
 * shows whether it is (design rule 4). Released, or once the run ends, it stops reading.
 */
class ReplyBody extends RpcTarget implements BodySource {
  #reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
  #concealer: Concealer;
  #rest: Uint8Array = new Uint8Array(0);
  #ended = false;
  #done: () => void;
  constructor(body: ReadableStream<Uint8Array>, patterns: Patterns, done: () => void) {
    super();
    this.#reader = body.getReader();
    this.#concealer = new Concealer(patterns);
    this.#done = done;
  }
  async read(): Promise<Uint8Array | null> {
    while (!this.#ended) {
      if (!this.#rest.length) {
        const next = await this.#reader.read();
        if (next.done || !next.value) {
          this.#ended = true;
          this.#done();
          const held = this.#concealer.end();
          return held.length ? held : null;
        }
        this.#rest = next.value;
      }
      const piece = this.#rest.subarray(0, BODY_CHUNK_BYTES);
      this.#rest = this.#rest.subarray(piece.length);
      const shown = this.#concealer.write(piece);
      if (shown.length) return shown;
    }
    return null;
  }
  [Symbol.dispose]() {
    this.#ended = true;
    void this.#reader.cancel().catch(() => {});
    this.#done();
  }
}

/**
 * The run's channel: the one object home hands the sandbox with the command, so a request that
 * reaches it came over the run's own link. It answers `request` and nothing else.
 */
export class BrokerRelay extends RpcTarget {
  #home: BrokerHome;
  #channel: string;
  constructor(home: BrokerHome, channel: string) {
    super();
    this.#home = home;
    this.#channel = channel;
  }
  request(head: unknown, first: unknown, more?: unknown): Promise<BrokerReply> { return this.#home.request(this.#channel, head, first, more); }
}

/**
 * Opens a route's key, the mesh secret it names, as each request that passed needs it: openFound
 * in the real broker, which asks the daemon on a device whose secrets are locked with a second key.
 */
export type KeyOpener = (route: RunRoute) => Uint8Array | Promise<Uint8Array>;

/** One run's broker at home: its routes and placeholders, whether it is alive, and the API calls under way. */
export class BrokerHome {
  #run: BrokerRun;
  #openKey: KeyOpener;
  #calls = new Set<AbortController>();
  /** The run's channel, which goes to the sandbox with the command. */
  readonly relay: BrokerRelay;

  constructor(routes: readonly BrokerRoute[], openKey: KeyOpener, channel = randomBytes(16).toString("hex")) {
    this.#run = startRun(routes, newPlaceholder, channel);
    this.#openKey = openKey;
    this.relay = new BrokerRelay(this, channel);
  }

  get alive(): boolean { return this.#run.alive; }
  /** What the sandbox gets: each route's name, its secret's variable and its placeholder. */
  get routes(): WireRoute[] { return wireRoutes(this.#run); }
  /** The command's `broker` option. */
  get option(): { routes: WireRoute[]; relay: BrokerRelay } { return { routes: this.routes, relay: this.relay }; }

  /** The run has ended: nothing is forwarded after this, and calls under way are cut. */
  end(): void {
    this.#run = endRun(this.#run);
    for (const call of this.#calls) call.abort();
    this.#calls.clear();
  }

  /** A request of the run, which reached home on the channel `via`. */
  async request(via: string, rawHead: unknown, rawFirst: unknown, more: unknown): Promise<BrokerReply> {
    const head = headSchema.safeParse(rawHead);
    if (!head.success || !isChunk(rawFirst) || (more !== undefined && more !== null && !isStub(more))) return answer(400, "the sandbox sent a request this cns cannot read.");
    const admitted = brokerAdmits(this.#run, { via, ...head.data });
    if (!admitted.ok) return answer(admitted.status, `refused: ${admitted.reason}`);
    const { checked } = admitted;
    const chunks = [rawFirst];
    let size = rawFirst.byteLength;
    if (more) {
      for (;;) {
        const chunk: unknown = await (more as BodySource).read();
        if (chunk === null || chunk === undefined) break;
        if (!isChunk(chunk)) return answer(400, "the sandbox sent a body this cns cannot read.");
        size += chunk.byteLength;
        if (size > MAX_BODY_BYTES) return answer(413, `a request's body holds at most ${MAX_BODY_BYTES / 1024 / 1024} MiB.`);
        chunks.push(chunk);
      }
    }
    const body = Buffer.concat(chunks);
    const unsent = bodyFault(checked, body);
    if (unsent) return answer(400, unsent);
    // The run may have ended while the body arrived.
    if (!this.#run.alive) return answer(403, "refused: the run has ended.");
    let key: Uint8Array;
    try { key = await this.#openKey(checked.route); }
    catch (error) { return answer(502, `the device that holds the key did not open it: ${errorMessage(error)}`); }
    // Opening may have waited for the daemon: a run that ended meanwhile sends nothing to the API.
    if (!this.#run.alive) { key.fill(0); return answer(403, "refused: the run has ended."); }
    let patterns: Patterns;
    let upstream: ReturnType<typeof upstreamRequest>;
    try {
      const fault = keyFault(key, MIN_CONCEALED_BYTES);
      if (fault) return answer(502, `the key ${checked.route.variable} cannot be brokered: ${fault}`);
      patterns = keyPatterns(key);
      upstream = upstreamRequest(checked, Buffer.from(key).toString("latin1"), body);
    } finally { key.fill(0); }
    const call = new AbortController();
    this.#calls.add(call);
    const done = () => { this.#calls.delete(call); };
    let response: Response;
    try {
      // Redirects are not followed, and the body is read as it came: a compressed one is refused below, never unpacked.
      response = await fetch(upstream.url, {
        method: upstream.method, headers: upstream.headers, ...upstream.body ? { body: upstream.body } : {}, redirect: "manual", signal: call.signal, decompress: false,
      } as RequestInit);
    } catch (error) {
      done();
      if (!this.#run.alive) return answer(403, "refused: the run has ended.");
      const text = Buffer.from(concealAll(patterns, Buffer.from(errorMessage(error)))).toString("utf8");
      return answer(502, `the API could not be reached: ${text}`);
    }
    const headers = [...response.headers.entries()];
    const fault = replyFault(response.status, headers);
    if (fault || !this.#run.alive) {
      void response.body?.cancel().catch(() => {});
      done();
      return fault ? answer(502, fault) : answer(403, "refused: the run has ended.");
    }
    const shown = replyHeaders(headers, patterns);
    if (!response.body) { done(); return { status: response.status, headers: shown }; }
    return { status: response.status, headers: shown, body: new ReplyBody(response.body, patterns, done) };
  }
}
