import assert from "node:assert/strict";
import test from "node:test";
import { cnsAt, holdsCommit, testDevices, type TestDevice } from "./test-support.js";

// Concealing secret values in the output of commands cns runs (docs/adr/0027-concealing-secret-values.md):
// cns secret run, and cns run --secret on one device, on several, and with a device on a cns that does not conceal.

const posix = process.platform !== "win32";
/** A release with --secret, from before concealing; CI fetches its tag (test.yml). */
const OLDER = "v2.34.0";
const olderHeld = holdsCommit(OLDER);
const M = "<concealed by cns>";
/** A fake value with characters that its URL-encoded and base64 forms spell differently. */
const TOKEN = "t0k/e2e+v@lue=1234";

type Devices = Awaited<ReturnType<typeof testDevices>>;

/** `device` in a mesh of its own, holding `secrets`. */
async function holding(devices: Devices, device: TestDevice, secrets: Record<string, string>): Promise<void> {
  const ok = async (args: string[], input = "") => {
    const result = await devices.cli(device, [...args, "--state", device.state], input);
    assert.equal(result.code, 0, result.output);
  };
  await ok(["mesh", "create", "home"]);
  for (const [name, value] of Object.entries(secrets)) await ok(["secret", "set", `home:${name}`], `${value}\n`);
}

test("cns secret run conceals the values in what the command prints, however it is cut, and --no-mask does not", { skip: !posix, timeout: 60000 }, async (t) => {
  const devices = await testDevices(t, "cns-conceal-");
  const laptop = await devices.device("laptop");
  await holding(devices, laptop, { TOKEN, PIN: "abc" });
  const script = [
    `printf 'whole %s.\\n' "$TOKEN"`,
    // Cut across two writes with a pause between them, then written one byte at a time.
    `printf 'cut %s' "\${TOKEN:0:7}"; sleep 0.3; printf '%s.\\n' "\${TOKEN:7}"`,
    `for ((i=0; i<\${#TOKEN}; i++)); do printf %s "\${TOKEN:$i:1}"; sleep 0.01; done; printf '\\n'`,
    `printf %s "$TOKEN" | base64`,
    `printf 'url %s\\n' '${encodeURIComponent(TOKEN)}'`,
    `printf 'pin %s\\n' "$PIN"`,
    `printf 'err %s\\n' "$TOKEN" >&2`,
    "exit 9",
  ].join("\n");
  const ran = await devices.cli(laptop, ["secret", "run", "--only", "TOKEN,PIN", "--", script]);
  assert.deepEqual([ran.code, ran.stdout, ran.stderr], [9, `whole ${M}.\ncut ${M}.\n${M}\n${M}\nurl ${M}\npin abc\n`,
    `cns: PIN is shorter than 4 bytes, so its value is not concealed in the output.\nerr ${M}\n`]);

  // Output with no value in it comes out as it was printed, byte for byte.
  const plain = Array.from({ length: 50000 }, (_, index) => `${index + 1}\n`).join("");
  const counted = await devices.cli(laptop, ["secret", "run", "--only", "TOKEN", "--", "seq 1 50000; seq 1 3 >&2"]);
  assert.deepEqual([counted.code, counted.stdout === plain, counted.stderr], [0, true, "1\n2\n3\n"]);

  const unmasked = await devices.cli(laptop, ["secret", "run", "--no-mask", "--only", "TOKEN,PIN", "--", `printf '%s %s' "$TOKEN" "$PIN"; exit 3`]);
  assert.deepEqual([unmasked.code, unmasked.stdout, unmasked.stderr], [3, `${TOKEN} abc`, ""]);
});

test("cns run --secret: the device conceals what the command prints, on one device or several", { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-conceal-run-");
  const hub = await devices.device("hub");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  for (const device of [hub, studio]) await devices.up(device);
  await devices.pair(hub, laptop);
  await devices.pair(studio, laptop);
  await holding(devices, laptop, { TOKEN });
  const print = `printf 'out %s\\n' "$TOKEN"; printf 'err %s' "$TOKEN" >&2; exit 4`;
  const one = await devices.cli(laptop, ["run", "hub", "--secret", "TOKEN", "--", print]);
  assert.deepEqual([one.code, one.stdout, one.stderr], [4, `out ${M}\n`, `err ${M}`]);
  const several = await devices.cli(laptop, ["run", "hub,studio", "--secret", "TOKEN", "--", `printf '%s\\n' "$TOKEN"`]);
  assert.equal(several.code, 0, several.output);
  assert.deepEqual(several.stdout.split("\n").filter(Boolean).sort(), [`hub: ${M}`, `studio: ${M}`]);
  assert.ok(!several.output.includes(TOKEN));
});

test("cns run --secret conceals on both sides: a device on a cns from before concealing is covered by the caller, and the reverse", {
  skip: !posix ? true : !olderHeld && !process.env.CI ? `this clone's history does not hold ${OLDER}: git fetch --depth=1 origin tag ${OLDER}` : false,
  timeout: 180000,
}, async (t) => {
  assert.ok(olderHeld, `${OLDER} is not in this clone's history: fetch it with git fetch --depth=1 origin tag ${OLDER}, as test.yml does`);
  const devices = await testDevices(t, "cns-conceal-older-");
  const older = await cnsAt(devices.root, OLDER);
  const old = await devices.device("old");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  await devices.up(old, undefined, older);
  await devices.up(hub);
  await devices.pair(old, laptop);
  await devices.pair(hub, laptop);
  await holding(devices, laptop, { TOKEN });
  const print = `printf 'out %s\\n' "$TOKEN"; printf 'err %s\\n' "$TOKEN" >&2`;
  // The older device prints the value as it is; this device conceals it before it shows it.
  const toOld = await devices.cli(laptop, ["run", "old", "--secret", "TOKEN", "--", print]);
  assert.deepEqual([toOld.code, toOld.stdout, toOld.stderr], [0, `out ${M}\n`, `err ${M}\n`]);
  // A caller on the older cns shows what it gets as it is: hub concealed it before it left hub.
  const fromOld = await devices.cli(laptop, ["run", "hub", "--secret", "TOKEN", "--", print], "", older);
  assert.deepEqual([fromOld.code, fromOld.stdout, fromOld.stderr], [0, `out ${M}\n`, `err ${M}\n`]);
  // Several devices, one of them older.
  const several = await devices.cli(laptop, ["run", "old,hub", "--secret", "TOKEN", "--", `printf '%s\\n' "$TOKEN"`]);
  assert.deepEqual(several.stdout.split("\n").filter(Boolean).sort(), [`hub: ${M}`, `old: ${M}`]);
});
