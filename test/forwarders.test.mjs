import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, sql, takeCalls, until } from "./support/api.mjs";

const { MANAGER, USER_MANAGER, ADMIN } = ROLE;
const everything = [];
const forwarded = async ({ identity }) => {
  everything.push(...(await takeCalls()));
  return everything.filter((c) => c.what === "published" && c.detail.topic.endsWith(`/${identity}`) && c.detail.topic.startsWith("out/")).map((c) => ({ by: c.detail.topic.split("/")[1], message: JSON.parse(c.detail.message) }));
};
/** Everything a reading set off, once it is quiet. */
const sends = async (device, message = { payload: { t: 1 } }) => {
  everything.length = 0;
  await takeCalls();
  await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, ...message }));
  await new Promise((r) => setTimeout(r, 700));
  return forwarded(device);
};
const template = async (decoderIds = []) => (await make("forwardtemplates", { name: `t ${randomUUID()}`, enabled: true, decoderIds, targets: [] })).id;
const forwarder = async (name, ownedBy, owner, more = {}) => ({
  name,
  topicPattern: "Hy/Post/Reading/+",
  owner,
  ownedBy,
  enabled: true,
  template: await template(),
  targets: [{ kind: "mqtt", topicTemplate: `out/${name}/{device.identity}` }],
  ...more,
});
const add = async (...values) => make("forwarders", await forwarder(...values), USER_MANAGER);
const sensor = () => make("sensors", { name: `s ${randomUUID()}`, identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "analog", max: 0, meta: {} });

test("each forwarder gets the message as the device sent it", async () => {
  const device = await createDevice();
  const wrap = await make("decoders", { name: `wrap ${randomUUID()}`, codec: "context.device.name = 'changed'; const p = JSON.parse(payload); return { wrapped: p, seen: context.device.name };" });
  const look = await make("decoders", { name: `look ${randomUUID()}`, codec: "return { plain: JSON.parse(payload), seen: context.device.name };" });
  await add("first", "device", device.id, { template: await template([wrap.id]) });
  await add("second", "device", device.id, { template: await template([look.id]) });
  const found = await sends(device);
  assert.deepEqual(found.find((f) => f.by === "second").message, { plain: { device: device.identity, payload: { t: 1 } }, seen: device.name });
  assert.deepEqual(found.find((f) => f.by === "first").message, { wrapped: { device: device.identity, payload: { t: 1 } }, seen: "changed" });
});

test("a forwarder runs on every device, on a site, on devices with a sensor, or on one device", async () => {
  const [river, farm] = [await make("sites", { name: "River", timezone: "UTC" }), await make("sites", { name: "Farm", timezone: "UTC" })];
  const level = await sensor();
  const [a, b] = [await createDevice({ site: river.id }), await createDevice({ site: farm.id })];
  for (let i = 0; i < 2; i++) await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())", [b.id, level.id, `${level.identity}:${i}`]);
  const made = [
    await add("all", "system"),
    await add("river", "site", river.id),
    await add("level", "sensor", level.id),
    await add("one", "device", a.id),
    await add("off", "site", river.id, { enabled: false }),
  ];
  const names = async (device) => (await sends(device)).map((f) => f.by).sort();
  assert.deepEqual(await names(a), ["all", "one", "river"]);
  assert.deepEqual(await names(b), ["all", "level"], "once, although it has two of that sensor");

  // It follows the device, and the forwarder itself can move.
  await call("PUT", `devices/${b.id}`, { as: MANAGER, body: { site: river.id } });
  assert.deepEqual(await names(b), ["all", "level", "river"]);
  const moved = await call("PUT", `forwarders/${made[1].id}`, { as: USER_MANAGER, body: { ownedBy: "sensor", owner: level.id } });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(await names(a), ["all", "one"]);
  const everyone = await call("PUT", `forwarders/${made[3].id}`, { as: USER_MANAGER, body: { ownedBy: "system" } });
  assert.equal(everyone.status, 200, everyone.text);
  assert.deepEqual(await names(b), ["all", "level", "one", "river"]);
  for (const { id } of made) await call("DELETE", `forwarders/${id}`, { as: USER_MANAGER });
});

test("a forwarder can't run on something that doesn't exist", async () => {
  const site = await make("sites", { name: "S", timezone: "UTC" });
  const [mine, own] = [await add("mine", "site", site.id), await createDevice()];
  for (const [ownedBy, owner] of [["site", randomUUID()], ["site", undefined], ["sensor", site.id], ["device", randomUUID()], ["user", randomUUID()], ["site", "x"]]) {
    const body = await forwarder("x", ownedBy, owner);
    assert.equal((await call("POST", "forwarders", { as: USER_MANAGER, body })).status, 400, `${ownedBy} ${owner}`);
    assert.equal((await call("POST", "forwarders", { as: USER_MANAGER, body: [body] })).status, 400, `${ownedBy} ${owner}`);
    assert.equal((await call("PUT", `forwarders/${mine.id}`, { as: USER_MANAGER, body: { ownedBy, owner } })).status, 400, `${ownedBy} ${owner}`);
    assert.equal((await call("PUT", "forwarders", { as: USER_MANAGER, body: { query: { id: mine.id }, update: { ownedBy, owner } } })).status, 400);
  }
  // A manager keeps to the forwarders of a device.
  for (const [ownedBy, owner] of [["site", site.id], ["system", undefined]])
    assert.equal((await call("POST", "forwarders", { as: MANAGER, body: await forwarder("x", ownedBy, owner) })).status, 403);
  assert.equal((await call("POST", "forwarders", { as: MANAGER, body: await forwarder("x", "device", own.id) })).status, 200);
  assert.equal((await call("PUT", `forwarders/${mine.id}`, { as: USER_MANAGER, body: { name: "renamed" } })).json.name, "renamed");
});

test("a site or a sensor stays while a forwarder needs it", async () => {
  const [site, level] = [await make("sites", { name: "Needed", timezone: "UTC" }), await sensor()];
  const rows = [await add("s", "site", site.id), await add("l", "sensor", level.id)];
  for (const path of [`sites/${site.id}`, `sensors/${level.id}`]) {
    const res = await call("DELETE", path, { as: ADMIN });
    assert.equal(res.status, 409, res.text);
    assert.match(res.json.message, /forwarder/);
  }
  for (const { id } of rows) await call("DELETE", `forwarders/${id}`, { as: USER_MANAGER });
  for (const path of [`sites/${site.id}`, `sensors/${level.id}`]) assert.equal((await call("DELETE", path, { as: ADMIN })).status, 200);
});

test("the starting template can deliver", async () => {
  const [found] = (await call("GET", "forwardtemplates?name=Parabl%20Forwarder", { as: MANAGER })).json;
  assert.deepEqual(found.targets.map(({ kind }) => kind), ["http"]);
});

test("the steps of a template run in the order they were saved", async () => {
  const device = await createDevice();
  const letter = (l) => make("decoders", { name: `${l} ${randomUUID()}`, codec: `const p = typeof payload === "object" && payload.way ? payload : { way: "" }; return { ...p, way: p.way + "${l}" };` });
  const renames = (to) => make("forwardmaps", { name: `${to} ${randomUUID()}`, values: { way: to } });
  const [a, b, c] = [await letter("a"), await letter("b"), await letter("c")];
  const [one, two] = [await renames("one"), await renames("two")];
  const template = async (values) => (await make("forwardtemplates", { name: `t ${randomUUID()}`, enabled: true, targets: [], ...values })).id;
  const ids = (list) => list.map(({ id }) => id);
  await add("cab", "device", device.id, { template: await template({ decoderIds: ids([c, a, b]) }) });
  await add("bca", "device", device.id, { template: await template({ decoderIds: ids([b]), transformerIds: ids([c, a]) }) });
  await add("acb", "device", device.id, { template: await template({ decoderIds: ids([a]), transformerIds: ids([c, b]) }) });
  await add("map12", "device", device.id, { template: await template({ decoderIds: ids([a]), mapIds: ids([one, two]) }) });
  await add("map21", "device", device.id, { template: await template({ decoderIds: ids([a]), mapIds: ids([two, one]) }) });
  // One that was deleted since is skipped.
  await add("gone", "device", device.id, { template: await template({ decoderIds: [b.id, randomUUID(), a.id] }) });
  const found = Object.fromEntries((await sends(device)).map((f) => [f.by, f.message]));
  assert.deepEqual([found.cab.way, found.bca.way, found.acb.way, found.gone.way], ["cab", "bca", "acb", "ba"]);
  assert.notDeepEqual(Object.keys(found.map12), Object.keys(found.map21), "the order of maps counts too");
});

test("a forwarder sends to other systems, not to devices", async () => {
  const device = await createDevice();
  const target = (topicTemplate) => ({ targets: [{ kind: "mqtt", topicTemplate }] });
  const mine = await add("plain", "device", device.id);
  for (const topic of ["Hy/Config/all", "Hy/Config/{device.identity}/Time", "Hy/Post/Function/x/restart/1", "Hy/Post/Variable/x/y", "$aws/things/x/shadow/update", "out/#", "out/+/x"]) {
    const body = await forwarder("x", "device", device.id, target(topic));
    for (const [method, path, sent] of [
      ["POST", "forwarders", body],
      ["PUT", `forwarders/${mine.id}`, target(topic)],
      ["PUT", "forwarders", { query: { id: mine.id }, update: target(topic) }],
      ["POST", "forwardtemplates", { name: "t", enabled: true, ...target(topic) }],
    ]) {
      const res = await call(method, path, { as: USER_MANAGER, body: sent });
      assert.equal(res.status, 400, `${method} ${path} ${topic} -> ${res.status}`);
    }
  }
  for (const topic of ["factory/Config/all", "hy/config", "HyOther/Config/x"]) assert.ok(await add("fine", "system", undefined, { ...target(topic), enabled: false }), topic);
  await call("DELETE", `forwarders/${mine.id}`, { as: USER_MANAGER });
});

test("what a message holds can't turn the topic into one of a device", async () => {
  const device = await createDevice();
  const targets = ["{payload.to}", "Hy/{payload.part}/x", "out/tried/{device.identity}"].map((topicTemplate) => ({ kind: "mqtt", topicTemplate }));
  const read = await make("decoders", { name: `read ${randomUUID()}`, codec: "return JSON.parse(payload).payload;" });
  const one = await add("tricky", "device", device.id, { targets, template: await template([read.id]) });
  const said = { payload: { to: `Hy/Post/Function/${device.identity}/restart/1`, part: "Config" } };
  const found = await sends(device, said);
  const topics = everything.filter((c) => c.what === "published").map((c) => c.detail.topic);
  assert.deepEqual(topics.filter((t) => !t.startsWith("out/")), []);
  assert.deepEqual(found[0]?.message, said.payload, "the message was read");
  assert.equal(found.length, 1, "the others are still sent, once");
  await call("DELETE", `forwarders/${one.id}`, { as: USER_MANAGER });
});
