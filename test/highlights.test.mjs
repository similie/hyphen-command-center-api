import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, reading, sql, until } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER } = ROLE;
const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;
const profile = (name) => make("deviceprofiles", { name: named(name) }, USER_MANAGER);
const sensor = (values = {}) => make("sensors", { name: "Sensor", identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "digital", pins: [], ...values }, USER_MANAGER);
const latest = async (query) => (await call("GET", "devices/latest", { as: VISITOR, query })).json;

test("the starting highlights are ordinary records: they can be changed and deleted", async () => {
  const all = (await call("GET", "highlights", { as: VISITOR, query: { sort: { position: "ASC" } } })).json;
  const soil = all.find((h) => h.name === "Soil moisture");
  // The firmware already sends a percentage.
  assert.deepEqual([soil.unit, soil.sources[0].key, soil.sources[0].scale ?? 1], ["%", "vwc", 1]);
  const rain = all.find((h) => h.name === "Rain");
  assert.deepEqual([rain.unit, rain.show], ["mm", "bar"]);
  assert.ok(all.every((h) => h.sources.every((s) => s.sensor)), "a profile is only used once somebody picks it");
  assert.equal((await call("PUT", `highlights/${soil.id}`, { as: USER_MANAGER, body: { name: "Water in the soil" } })).json.name, "Water in the soil");
  assert.equal((await call("DELETE", `highlights/${soil.id}`, { as: USER_MANAGER })).status, 200);
});

test("one highlight can come from several device profiles, each with its own parameter", async () => {
  const [four, three] = [await profile("Logger 4"), await profile("Logger 3")];
  const made = await make(
    "highlights",
    { name: named("Temperature"), unit: "°C", decimals: 1, show: "line", sources: [{ profile: four.id, key: "t" }, { profile: three.id, key: "temp", scale: 0.1, offset: -40, noReading: [-999, "n/a"] }] },
    USER_MANAGER,
  );
  assert.deepEqual(made.sources, [
    { profile: four.id, key: "t" },
    { profile: three.id, key: "temp", scale: 0.1, offset: -40, noReading: [-999, "n/a"] },
  ]);
  const seen = await call("GET", `highlights/${made.id}`, { as: VISITOR });
  assert.deepEqual(seen.json, made);
});

test("a sensor nobody has seen before can be highlighted without a change in the code", async () => {
  const mine = await sensor({ name: "Snow pillow" });
  const made = await make("highlights", { name: named("Snow depth"), unit: "cm", decimals: 0, show: "bar", sources: [{ sensor: mine.id, key: "data.depth" }] }, USER_MANAGER);
  assert.equal(made.sources[0].sensor, mine.id);
});

test("a highlight that can't be right is refused, with a reason", async () => {
  const { id } = await profile("P");
  const { id: sid } = await sensor();
  const good = () => ({ name: named("Level"), unit: "m", decimals: 2, show: "line", sources: [{ profile: id, key: "l" }] });
  const saved = await make("highlights", good(), USER_MANAGER);
  const wrong = {
    "no name": { name: " " },
    "the name of another": { name: saved.name.toUpperCase() },
    "a unit that isn't text": { unit: 5 },
    decimals: { decimals: 1.5 },
    "too many decimals": { decimals: 11 },
    "an unknown display": { show: "gauge" },
    "sources that aren't a list": { sources: {} },
    "a source from nowhere": { sources: [{ key: "l" }] },
    "a source from two places": { sources: [{ profile: id, sensor: sid, key: "l" }] },
    "a profile that doesn't exist": { sources: [{ profile: randomUUID(), key: "l" }] },
    "a sensor that is a profile": { sources: [{ sensor: id, key: "l" }] },
    "no parameter": { sources: [{ profile: id, key: "" }] },
    "the same source twice": { sources: [{ profile: id, key: "l" }, { profile: id, key: "l", scale: 2 }] },
    "times zero": { sources: [{ profile: id, key: "l", scale: 0 }] },
    "a scale that isn't a number": { sources: [{ profile: id, key: "l", scale: "2" }] },
    "an offset that isn't a number": { sources: [{ profile: id, key: "l", offset: null }] },
    "an alert, which belongs elsewhere": { sources: [{ profile: id, key: "l", above: 5 }] },
  };
  for (const [what, change] of Object.entries(wrong)) {
    const body = { ...good(), ...change };
    const answers = [
      await call("POST", "highlights", { as: USER_MANAGER, body }),
      await call("POST", "highlights/seek", { as: USER_MANAGER, body: { criteria: { name: randomUUID() }, initialValues: body } }),
    ];
    // A highlight may keep its own name, in other letters too.
    if (what !== "the name of another")
      answers.push(
        await call("PUT", `highlights/${saved.id}`, { as: USER_MANAGER, body: change }),
        await call("PUT", "highlights", { as: USER_MANAGER, body: { query: { id: saved.id }, update: change } }),
      );
    for (const [i, res] of answers.entries()) {
      assert.ok([400, 409].includes(res.status), `${what}, ${i}: ${res.status} ${res.text}`);
      assert.ok(res.json.message.length > 10 && !/database/i.test(res.json.message), res.text);
    }
  }
  assert.deepEqual((await call("GET", `highlights/${saved.id}`, { as: VISITOR })).json, saved);
});

test("a sensor or profile that is in use can't be deleted by accident, and leaves no loose ends", async () => {
  const mine = await sensor();
  const device = await createDevice();
  await call("POST", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, identity: mine.identity } });
  for (const [path, body] of [[`sensors/${mine.id}`], ["sensors", { id: mine.id }], ["sensors", { sensorType: "digital" }]]) {
    const res = await call("DELETE", path, { as: USER_MANAGER, body });
    assert.equal(res.status, 409, `${path}: ${res.text}`);
    assert.match(res.json.message, /on a device/);
  }
  const { id } = await profile("Gone soon");
  const made = await make("highlights", { name: named("Both"), sources: [{ profile: id, key: "a" }, { sensor: mine.id, key: "a" }] }, USER_MANAGER);
  assert.equal((await call("DELETE", `deviceprofiles/${id}`, { as: USER_MANAGER })).status, 200);
  await call("DELETE", `devices/${device.id}`, { as: MANAGER });
  assert.equal((await call("DELETE", `sensors/${mine.id}`, { as: USER_MANAGER })).status, 200);
  assert.deepEqual((await call("GET", `highlights/${made.id}`, { as: VISITOR })).json.sources, []);
});

test("how many devices have a sensor", async () => {
  const mine = await sensor();
  for (const device of [await createDevice(), await createDevice()])
    await call("POST", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, identity: mine.identity } });
  const usage = (await call("GET", "sensors/usage", { as: VISITOR })).json;
  assert.equal(usage.find((u) => u.sensor === mine.id).devices, 2);
});

test("the latest reading of each device, with what is needed to understand it", async () => {
  const [site, p, mine] = [await make("sites", { name: "Lab", timezone: "UTC" }), await profile("Lab"), await sensor()];
  const device = await createDevice({ site: site.id, profile: p.id });
  const silent = await createDevice({ site: site.id });
  const added = (await call("POST", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, identity: mine.identity } })).json;
  await reading(device.identity, { payload: { t: 1 } });
  await reading(device.identity, { payload: { t: -9999 } });
  // None of these are readings, and a command can hold a password.
  for (const topic of ["Function", "Variable", "Register", "Heartbeat", "Maintain"])
    await reading(device.identity, { payload: { secret: "hidden" } }, `Hy/Post/${topic}/${device.identity}`);
  await reading(device.identity, { payload: {} }, `Hy/Get/Devices/${device.identity}`);
  await call("POST", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, identity: mine.identity } });

  for (const query of [{ site: site.id }, { profile: p.id }, { sensor: mine.id }, { device: device.id }]) {
    const found = (await latest(query)).find((r) => r.device.id === device.id);
    assert.equal(found.device.name, device.name);
    assert.deepEqual(found.message.content.payload, { t: -9999 }, "the raw value, as it was sent");
    assert.ok(Date.now() - new Date(found.message.receivedAt) < 60_000);
    assert.ok(!JSON.stringify(found).includes("hidden"));
  }
  const inSite = await latest({ site: site.id });
  assert.deepEqual(inSite.map((r) => r.device.id).sort(), [device.id, silent.id].sort());
  assert.equal(inSite.find((r) => r.device.id === silent.id).message, null);
  assert.ok(added.sensor.key);
  assert.equal((await call("GET", "devices/latest", { as: VISITOR, query: { site: "x' or 1=1" } })).status, 400);
});

test("a message with nothing to look into is still a message", async () => {
  const device = await createDevice({ identity: "abcdef0123456789abcdef01" });
  await reading(device.identity, "5");
  const [found] = await latest({ device: device.id });
  assert.equal(found.message.content, null);
});

const settingsOf = async (device) => (await call("GET", `devices/sensor/${device.id}`, { as: VISITOR })).json.settings.map(({ key, nickname, overrides }) => ({ key, nickname, overrides }));

test("a device's settings survive the list of sensors it reports", async () => {
  const mine = await sensor({ name: "Level", identity: "level_test", pins: ["35", "36"] });
  await make("highlights", { name: named("Level"), unit: "m", sources: [{ sensor: mine.id, key: "dist", scale: -0.01, offset: 5, ask: "Height above the riverbed" }] }, USER_MANAGER);
  const device = await createDevice();
  const report = (...keys) => deviceMessage(`Hy/Get/Devices/${device.identity}`, JSON.stringify({ device: device.identity, payload: Object.fromEntries(keys.map((k, i) => [i, k])) }));
  const rows = async () => (await sql("select key from device_sensor where device = $1 order by key", [device.id])).map((r) => r.key);

  await report("level_test:35");
  await until("the sensor", async () => (await rows()).length === 1);
  const setting = { key: "level_test:35", nickname: "Under the bridge", overrides: { dist: { offset: 5.13 } } };
  const save = (body, as = MANAGER) => call("PUT", "devices/sensor-setting", { as, body: { deviceId: device.id, ...body } });
  const saved = await save(setting);
  assert.equal(saved.status, 200, saved.text);
  const first = (await sql("select id from device_sensor where device = $1", [device.id]))[0].id;

  await report("level_test:35");
  await until("the list is made again", async () => (await sql("select id from device_sensor where device = $1", [device.id]))[0]?.id !== first);
  assert.deepEqual(await settingsOf(device), [setting]);

  await report("battery"); // it drops out for a while
  await until("the sensor is gone", async () => (await rows()).join() === "battery");
  await report("level_test:35");
  await until("the sensor is back", async () => (await rows()).join() === "level_test:35");
  assert.deepEqual(await settingsOf(device), [setting]);
  assert.deepEqual((await latest({ device: device.id }))[0].settings, [setting]);

  // Someone who removes the sensor means it.
  await call("DELETE", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, sensorKey: "level_test:35" } });
  assert.deepEqual(await settingsOf(device), []);
});

test("settings for a value that comes from the device profile", async () => {
  const p = await profile("Buoy");
  await make("highlights", { name: named("Waves"), unit: "m", sources: [{ profile: p.id, key: "wave" }] }, USER_MANAGER);
  const device = await createDevice({ profile: p.id });
  const save = (body) => call("PUT", "devices/sensor-setting", { as: MANAGER, body: { deviceId: device.id, ...body } });
  assert.equal((await save({ key: "*", overrides: { wave: { show: "hidden" } } })).status, 200);
  assert.deepEqual(await settingsOf(device), [{ key: "*", nickname: null, overrides: { wave: { show: "hidden" } } }]);
  assert.equal((await save({ key: "*", overrides: {} })).status, 200);
  assert.deepEqual(await settingsOf(device), [], "an empty setting is no setting");
  for (const body of [
    { key: "nothing:1", nickname: "x" },
    { key: "*", overrides: { other: { offset: 1 } } },
    { key: "*", overrides: { wave: { offset: "1" } } },
    { key: "*", overrides: { wave: { scale: 0 } } },
    { key: "*", overrides: { wave: { show: "gauge" } } },
    { key: "*", overrides: { wave: { alarm: 3 } } },
    { key: "*", overrides: [] },
    { key: "*", nickname: 5 },
    { key: undefined },
  ])
    assert.equal((await save(body)).status, 400, JSON.stringify(body));
  assert.equal((await call("PUT", "devices/sensor-setting", { as: MANAGER, body: { deviceId: randomUUID(), key: "*" } })).status, 404);
});
