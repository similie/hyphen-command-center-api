import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, onlineDevice, sql, until } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER } = ROLE;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const library = (values = {}) => make("sensors", { name: `s ${randomUUID()}`, identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "analog", max: 0, meta: {}, ...values }, USER_MANAGER);
const add = (device, sensor, more = {}) => call("POST", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, identity: sensor.identity, ...more } });
const added = async (device, sensor, more) => {
  const res = await add(device, sensor, more);
  assert.equal(res.status, 200, res.text);
  return res.json;
};
const remove = (device, sensorKey, more = {}) => call("DELETE", "devices/sensor", { as: MANAGER, body: { deviceId: device.id, sensorKey, ...more } });
const listed = async (device) => (await call("GET", `devices/sensor/${device.id}`, { as: VISITOR })).json;
const keys = async (device) => (await listed(device)).sensors.map((s) => s.relation.key).sort();
const command = async (id) => (await call("GET", "devicesconfig", { as: MANAGER, query: { where: { id } } })).json[0];
const answer = async (device, row, value) => {
  await deviceMessage(`Hy/Post/Function/Result/${device.identity}/${row.actionName}/${row.id}`, JSON.stringify({ value, id: device.identity, request: row.id }));
  return until("the answer is stored", async () => ((await command(row.id)).state !== 0 ? command(row.id) : null));
};
const reports = (device, list) => deviceMessage(`Hy/Get/Devices/${device.identity}`, JSON.stringify({ device: device.identity, payload: Object.fromEntries(list.map((k, i) => [i, k])) }));
const registers = async (device, functions) => {
  await deviceMessage(`Hy/Post/Register/${device.identity}`, JSON.stringify({ id: device.identity, functions, variables: [], functionCount: functions.length, variableCount: 0 }));
  await until("it is registered", async () => (await sql("select 1 from device_registration where identity = $1", [device.identity])).length);
};
const refused = (res, status, words) => {
  assert.equal(res.status, status, res.text);
  assert.match(res.json.message, words);
};

describe("sensors on devices", { concurrency: 8 }, () => {
  test("each sensor uses its own pins and its own limit", async () => {
    const [level, relay, plain] = [await library({ pins: ["33", "35"] }), await library({ pins: ["12"], max: 1 }), await library()];
    const device = await createDevice();
    assert.equal((await added(device, relay)).sensor.key, `${relay.identity}:12`);
    refused(await add(device, relay), 409, /1/);
    assert.equal((await added(device, level)).sensor.key, `${level.identity}:33`);
    assert.equal((await added(device, level)).sensor.key, `${level.identity}:35`);
    refused(await add(device, level), 409, /33, 35/);
    assert.equal((await added(device, plain)).sensor.key, plain.identity);
    refused(await add(device, plain), 409, /already/);
  });

  test("a sensor that is stored twice is shown once", async () => {
    const [device, sensor] = [await createDevice(), await library()];
    await added(device, sensor);
    await sql("insert into device_sensor (id, device, sensor, key, created_at, updated_at) select gen_random_uuid(), device, sensor, key, created_at, updated_at from device_sensor where device = $1", [device.id]);
    const [latest] = (await call("GET", "devices/latest", { as: VISITOR, query: { device: device.id } })).json;
    assert.deepEqual(latest.sensors, [{ key: sensor.identity, sensor: sensor.id }]);
  });

  test("a pin can be chosen, and is never used twice", async () => {
    const [a, b] = [await library({ pins: ["33", "35", "36"] }), await library({ pins: ["35", "39"] })];
    const device = await createDevice();
    assert.equal((await added(device, a, { pin: "35" })).sensor.key, `${a.identity}:35`);
    refused(await add(device, b, { pin: "35" }), 409, /35/);
    refused(await add(device, b, { pin: "12" }), 400, /35, 39/);
    assert.equal((await added(device, b)).sensor.key, `${b.identity}:39`);
  });

  test("sensors on one SDI-12 wire share the pin and get their own address", async () => {
    const [weather, soil] = [await library({ sensorType: "sdi-12", max: 1 }), await library({ sensorType: "sdi-12", pins: ["32"] })];
    const device = await createDevice();
    assert.equal((await added(device, weather)).sensor.key, `${weather.identity}:0`);
    assert.equal((await added(device, soil)).sensor.key, `${soil.identity}:1:32`);
    assert.equal((await added(device, soil)).sensor.key, `${soil.identity}:2:32`);
  });

  test("two people who add a sensor at the same moment get two different pins", async () => {
    const level = await library({ pins: ["33", "35", "36"] });
    const device = await createDevice();
    const found = await Promise.all([1, 2, 3].map(() => added(device, level)));
    assert.equal(new Set(found.map((f) => f.sensor.key)).size, 3);
  });

  test("a profile can say how many sensors its devices hold", async () => {
    const profile = await make("deviceprofiles", { name: "Small", configSchema: {}, defConfigSchema: {}, sensorLimit: 2 }, USER_MANAGER);
    assert.equal(profile.sensorLimit, 2);
    const device = await createDevice({ profile: profile.id });
    const free = await createDevice();
    const kinds = [await library(), await library(), await library()];
    for (const kind of kinds) await added(free, kind);
    await added(device, kinds[0]);
    await added(device, kinds[1]);
    refused(await add(device, kinds[2]), 409, /2/);
    for (const sensorLimit of [0, -1, 1.5, "3"])
      assert.equal((await call("PUT", `deviceprofiles/${profile.id}`, { as: USER_MANAGER, body: { sensorLimit } })).status, 400, String(sensorLimit));
    assert.equal((await call("PUT", `deviceprofiles/${profile.id}`, { as: USER_MANAGER, body: { sensorLimit: null } })).json.sensorLimit, null);
  });

  test("a sensor stays listed, with its settings, until the device confirms it is gone", async () => {
    const device = await onlineDevice();
    const { sensor, command: adding } = await added(device, await library());
    await answer(device, adding, 1);
    await sql("insert into device_sensor_setting (device, key, nickname, created_at, updated_at) values ($1, $2, 'North', now(), now())", [device.id, sensor.key]);
    const res = await remove(device, sensor.key);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.removed, false);
    assert.equal(res.json.command.actionName, "removeDevice");
    assert.deepEqual(await keys(device), [sensor.key]);
    assert.equal((await answer(device, res.json.command, -1)).state, -1);
    assert.deepEqual([await keys(device), (await listed(device)).settings[0].nickname], [[sensor.key], "North"]);

    const again = (await remove(device, sensor.key)).json;
    await answer(device, again.command, 0); // the place it had
    await until("it is off the list", async () => !(await keys(device)).length);
    assert.deepEqual((await listed(device)).settings, []);
  });

  test("a sensor that never reached the device is simply taken back", async () => {
    const device = await createDevice();
    const { sensor, command: adding } = await added(device, await library());
    assert.equal(adding.sentCount, 0);
    const res = (await remove(device, sensor.key)).json;
    assert.deepEqual([res.removed, res.command], [true, null]);
    assert.deepEqual(await keys(device), []);
    assert.equal((await command(adding.id)).state, 2);
  });

  test("a sensor can be taken off the list only, when the device is gone or doesn't have it", async () => {
    const device = await onlineDevice();
    const { sensor } = await added(device, await library());
    const res = (await remove(device, sensor.key, { listOnly: true })).json;
    assert.deepEqual([res.removed, res.command], [true, null]);
    assert.deepEqual(await keys(device), []);
    refused(await remove(device, sensor.key), 406, /not found/i);
  });

  test("hardware that doesn't take sensors from here isn't sent anything", async () => {
    const device = await onlineDevice();
    await registers(device, ["blink"]);
    const { sensor, command: none } = await added(device, await library());
    assert.equal(none, null);
    assert.deepEqual(await keys(device), [sensor.key]);
    const res = (await remove(device, sensor.key)).json;
    assert.deepEqual([res.removed, res.command], [true, null]);
    refused(await call("PUT", "devices/sensor", { as: MANAGER, body: { deviceId: device.id } }), 409, /list/);
    const other = await onlineDevice();
    await registers(other, ["addDevice", "removeDevice", "showDevices"]);
    assert.ok((await added(other, await library())).command);
  });

  test("the list from the device counts, but a sensor that is on its way stays", async () => {
    const device = await onlineDevice();
    const [here, gone, coming, found] = [await library(), await library(), await library(), await library()];
    await answer(device, (await added(device, here)).command, 1);
    await answer(device, (await added(device, gone)).command, 1);
    await added(device, coming);
    const before = (await listed(device)).sensors.find((s) => s.relation.key === here.identity).relation.id;
    await reports(device, [here.identity, found.identity, "", "unknown:4"]);
    await until("the list is taken over", async () => {
      const now = await keys(device);
      return !now.includes(gone.identity) && now.includes(found.identity);
    });
    assert.deepEqual(await keys(device), [here.identity, coming.identity, found.identity].sort());
    assert.equal((await listed(device)).sensors.find((s) => s.relation.key === here.identity).relation.id, before, "nothing is made again");
    // Something that isn't a list changes nothing.
    for (const payload of [undefined, null, "x", 5]) await deviceMessage(`Hy/Get/Devices/${device.identity}`, JSON.stringify({ device: device.identity, payload }));
    await wait(400);
    assert.equal((await keys(device)).length, 3);
  });

  test("asking for the list gives the command, so that its answer can be followed", async () => {
    const device = await onlineDevice();
    const res = await call("PUT", "devices/sensor", { as: MANAGER, body: { deviceId: device.id } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.command.actionName, "showDevices");
    assert.equal(res.json.command.sentCount, 1);
  });
});
