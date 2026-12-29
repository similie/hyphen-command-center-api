// The phone in the field: a key per device for pairing, and what was done during a visit.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { ROLE, call, createDevice, make, session, sign, sql, stack } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const HOUR = 3600e3;
const visit = (device, more = {}) => ({
  id: randomUUID(),
  device: device.id,
  startedAt: new Date(Date.now() - 3 * HOUR).toISOString(),
  endedAt: new Date(Date.now() - 2.5 * HOUR).toISOString(),
  note: "The cable is new",
  checks: {
    ready: true,
    version: "0.1.2",
    status: { online: true, signal: 19, network: "cellular", stored: 0, sd: true },
    readings: [{ label: "Air temperature", value: 27.4, unit: "°C" }, { label: "Rain", value: null }],
  },
  changes: [],
  ...more,
});
const send = (body, as = MANAGER) => call("POST", "visits/record", { as, body });
const visits = async (device) => (await call("GET", "visits/recent", { as: MANAGER, query: { device: device.id } })).json;
const refused = async (body, reason, status = 400) => {
  const res = await send(body);
  assert.deepEqual([res.status, reason.test(res.json?.message)], [status, true], res.text);
};

describe("keys for pairing", () => {
  test("a manager gets the key that the device works out too, and never the private key", async () => {
    const device = await createDevice({ name: "River" });
    const [{ key: pem }] = await sql("select key from certificate where identity = $1", [device.identity]);
    const secret = pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
    const expected = createHmac("sha256", secret).update(`hyphen-ble-v1:${device.identity}`).digest("base64");
    const res = await call("GET", "visits/keys", { as: MANAGER });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.find((one) => one.device === device.id), { device: device.id, key: expected });
    assert.ok(!res.text.includes("PRIVATE KEY") && !res.text.includes(secret.slice(40, 80)));
    const raw = await fetch(`${stack.api}visits/keys`, { headers: { authentication: `Bearer ${session(MANAGER)}` } });
    assert.match(raw.headers.get("cache-control"), /no-store/);
  });

  test("line endings make no difference, and a device without a usable key is left out", async () => {
    const [windows, broken, without] = [await createDevice(), await createDevice(), await createDevice()];
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const save = (device, key) => sql("update certificate set key = $2 where identity = $1", [device.identity, key]);
    await save(windows, pem);
    const keys = async () => new Map((await call("GET", "visits/keys", { as: MANAGER })).json.map((one) => [one.device, one.key]));
    const before = (await keys()).get(windows.id);
    await save(windows, `Bag Attributes\r\n${pem.replaceAll("\n", "\r\n")}\r\n\r\n`);
    await save(broken, "not a key");
    await sql("delete from certificate where identity = $1", [without.identity]);
    const after = await keys();
    assert.equal(after.get(windows.id), before);
    assert.deepEqual([after.has(broken.id), after.has(without.id)], [false, false]);
  });

  test("nobody below a manager gets keys or sees visits", async () => {
    const device = await createDevice();
    for (const [method, path] of [["GET", "visits/keys"], ["GET", "visits/recent"], ["POST", "visits/record"]]) {
      const body = method === "POST" ? visit(device) : undefined;
      assert.equal((await call(method, path, { as: VISITOR, body })).status, 403, path);
      assert.equal((await call(method, path, { body })).status, 401, path);
    }
    // There is no other way in, not even for an admin.
    for (const [method, path] of [["GET", "visits"], ["POST", "visits"], ["PUT", `visits/${randomUUID()}`], ["DELETE", `visits/${randomUUID()}`], ["GET", "visits/stream"]]) {
      assert.ok([403, 404].includes((await call(method, path, { as: ADMIN, body: method === "GET" ? undefined : {} })).status), `${method} ${path}`);
    }
  });
});

describe("visits", () => {
  test("a visit is kept with the person who sent it", async () => {
    const device = await createDevice();
    const body = visit(device);
    const res = await send(body);
    assert.equal(res.status, 200, res.text);
    const [kept] = await visits(device);
    assert.deepEqual([kept.id, kept.device, kept.startedAt, kept.endedAt, kept.note, kept.personName], [body.id, device.id, body.startedAt, body.endedAt, body.note, `Role ${MANAGER}`]);
    assert.deepEqual([kept.checks, kept.changes], [body.checks, []]);
    assert.ok(Date.now() - Date.parse(kept.sentAt) < 10_000, "when it arrived");
  });

  test("sending it again, or twice at once, keeps one", async () => {
    const device = await createDevice();
    const body = visit(device);
    const answers = await Promise.all([1, 2, 3, 4].map(() => send(body)));
    assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200, 200]);
    assert.equal((await send({ ...body, note: "Another" })).json.note, "The cable is new", "the first one stays");
    assert.equal((await visits(device)).length, 1);
    const uid = randomUUID();
    const other = await send(body, sign({ uid, user: { uid, name: "Else", role: MANAGER } }));
    assert.equal(other.status, 409, "nobody else can take its place");
  });

  test("the newest comes first, and without a device the last one of each", async () => {
    const [one, two] = [await createDevice(), await createDevice()];
    const at = (hours) => ({ startedAt: new Date(Date.now() - hours * HOUR - 60_000).toISOString(), endedAt: new Date(Date.now() - hours * HOUR).toISOString() });
    // An older visit can arrive later.
    for (const [device, hours, note] of [[one, 5, "b"], [one, 1, "c"], [one, 30, "a"], [two, 9, "z"]]) await send(visit(device, { ...at(hours), note }));
    assert.deepEqual((await visits(one)).map(({ note }) => note), ["c", "b", "a"]);
    const last = (await call("GET", "visits/recent", { as: MANAGER })).json.filter(({ device }) => [one.id, two.id].includes(device));
    assert.deepEqual(last.map(({ note }) => note).sort(), ["c", "z"]);
  });

  test("a phone with a wrong clock doesn't write in the future", async () => {
    const device = await createDevice();
    const start = Date.now() + 400 * 24 * HOUR;
    await send(visit(device, { startedAt: new Date(start).toISOString(), endedAt: new Date(start + HOUR / 2).toISOString() }));
    const [kept] = await visits(device);
    assert.ok(Math.abs(Date.parse(kept.endedAt) - Date.now()) < 10_000);
    assert.equal(Date.parse(kept.endedAt) - Date.parse(kept.startedAt), HOUR / 2, "it took as long");
  });

  test("what doesn't fit is refused with a reason", async () => {
    const device = await createDevice();
    const checks = visit(device).checks;
    await refused(visit(device, { id: "7" }), /id/i);
    await refused(visit({ id: randomUUID() }), /device/i, 404);
    await refused(visit(device, { startedAt: "yesterday" }), /started/i);
    await refused(visit(device, { startedAt: new Date().toISOString() }), /before/i);
    await refused(visit(device, { note: "x".repeat(5001) }), /too long/i);
    await refused(visit(device, { checks: { ...checks, status: { deep: { er: 1 } } } }), /check/i);
    await refused(visit(device, { checks: { ...checks, readings: Array(201).fill({ label: "a", value: 1 }) } }), /readings/i);
    await refused(visit(device, { changes: [{ kind: "firmware" }] }), /change/i);
    await refused(visit(device, { privateKey: "x" }), /privateKey/);
    assert.deepEqual(await visits(device), []);
    assert.equal((await send(visit(device, { note: "  " }))).json.note, null);
  });

  test("visits go when their device goes", async () => {
    const device = await createDevice();
    const { id } = (await send(visit(device))).json;
    assert.equal((await sql("select count(*)::int as n from device_visit where id = $1", [id]))[0].n, 1);
    assert.equal((await call("DELETE", `devices/${device.id}`, { as: ADMIN, body: {} })).status, 200);
    assert.deepEqual(await sql("select id from device_visit where id = $1", [id]), []);
  });
});

describe("what a visit changed", () => {
  test("a password that was set is never kept", async () => {
    const device = await createDevice();
    const changes = [
      { kind: "call", name: "setWifi", value: "Office|very secret", answer: "1" },
      { kind: "call", name: "setPublicationInterval", value: "5", answer: "1" },
      { kind: "call", name: "reboot", answer: null },
    ];
    const kept = (await send(visit(device, { changes }))).json.changes;
    assert.deepEqual(kept, [{ kind: "call", name: "setWifi", answer: "1" }, changes[1], { kind: "call", name: "reboot", answer: null }]);
    const [{ all }] = await sql("select row_to_json(v)::text as all from device_visit v where device = $1", [device.id]);
    assert.ok(!all.includes("very secret"));
  });

  /** A sensor that measures down, so what it means depends on how high it hangs. */
  const river = async () => {
    const sensor = await make("sensors", { name: `Down ${randomUUID().slice(0, 6)}`, identity: `down_${randomUUID().slice(0, 6)}`, max: 1 });
    await make("highlights", { name: `Level ${randomUUID().slice(0, 6)}`, unit: "m", decimals: 2, show: "line", sources: [{ sensor: sensor.id, key: "dist", scale: -0.001, ask: "Height above zero" }, { sensor: sensor.id, key: "temp" }] });
    const device = await createDevice(), key = `${sensor.identity}:35`;
    await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())", [device.id, sensor.id, key]);
    const set = async (overrides, nickname) => assert.equal((await call("PUT", "devices/sensor-setting", { as: MANAGER, body: { deviceId: device.id, key, overrides, nickname } })).status, 200);
    const now = async () => (await sql("select nickname, overrides from device_sensor_setting where device = $1 and key = $2", [device.id, key]))[0];
    const height = (from, to, more = {}) => ({ kind: "offset", key, parameter: "dist", label: "Water level", unit: "m", from, to, read: 1.42, ...more });
    return { device, key, set, now, height };
  };

  test("a height is saved with the visit, beside what else is set there", async () => {
    const { device, set, now, height } = await river();
    await set({ dist: { offset: 4.2, label: "At the bridge" }, temp: { show: "hidden" } }, "Bridge");
    const kept = (await send(visit(device, { changes: [height(4.2, 4.35)] }))).json.changes;
    assert.deepEqual(kept, [height(4.2, 4.35, { saved: true })]);
    assert.deepEqual(await now(), { nickname: "Bridge", overrides: { dist: { offset: 4.35, label: "At the bridge" }, temp: { show: "hidden" } } });
  });

  test("the first height of a device, and two in one visit", async () => {
    const { device, now, height } = await river();
    const kept = (await send(visit(device, { changes: [height(null, 4), height(4, 4.1)] }))).json.changes;
    assert.deepEqual(kept.map(({ saved }) => saved), [true, true]);
    assert.deepEqual((await now()).overrides, { dist: { offset: 4.1 } });
  });

  test("somebody's newer height in Command Center stays, and the visit says so", async () => {
    const { device, set, now, height } = await river();
    await set({ dist: { offset: 4.2 } });
    const body = visit(device, { changes: [height(4.2, 4.35)] });
    await set({ dist: { offset: 5 } });
    const res = await send(body);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.changes, [height(4.2, 4.35, { saved: false, now: 5 })]);
    assert.deepEqual((await now()).overrides, { dist: { offset: 5 } });
  });

  test("sending again doesn't put an old height back", async () => {
    const { device, set, now, height } = await river();
    const body = visit(device, { changes: [height(null, 4)] });
    await send(body);
    assert.deepEqual((await now()).overrides, { dist: { offset: 4 } });
    await set({});
    await send(body);
    assert.equal(await now(), undefined);
  });

  test("a sensor that is gone doesn't lose the visit", async () => {
    const { device, key, height } = await river();
    await sql("delete from device_sensor where device = $1 and key = $2", [device.id, key]);
    const res = await send(visit(device, { changes: [height(null, 4)] }));
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.changes, [height(null, 4, { saved: false })]);
    await refused(visit(device, { changes: [height(null, "4")] }), /number/i);
  });
});
