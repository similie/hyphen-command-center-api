import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, sql, takeCalls, until } from "./support/api.mjs";

const { VISITOR, MANAGER } = ROLE;
const place = (device, site, as = MANAGER) => call("PUT", `devices/${device.id}`, { as, body: { site } });

test("a device can be put in a site, and deleting the site keeps the device", async () => {
  const site = await make("sites", { name: "North farm", timezone: "America/Bogota", notes: "Two fields" }, MANAGER);
  const [a, b] = [await createDevice({ site: site.id }), await createDevice()];
  assert.equal(a.site, site.id);
  assert.equal(b.site, null);
  assert.equal((await place(b, site.id)).json.site, site.id);

  const inside = await call("GET", "devices", { as: VISITOR, query: { where: { site: site.id } } });
  assert.deepEqual(inside.json.map((d) => d.id).sort(), [a.id, b.id].sort());

  assert.equal((await call("DELETE", `sites/${site.id}`, { as: MANAGER })).status, 200);
  for (const { id } of [a, b]) {
    const res = await call("GET", `devices/${id}`, { as: VISITOR });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.site, null);
  }
});

test("a device can leave its site", async () => {
  const site = await make("sites", { name: "Harbour", timezone: "Europe/Oslo" });
  const device = await createDevice({ site: site.id });
  assert.equal((await place(device, null)).json.site, null);
});

test("a device can't be put in a site that doesn't exist", async () => {
  const device = await createDevice();
  for (const site of [randomUUID(), "x", 5, {}]) {
    assert.equal((await place(device, site)).status, 400, JSON.stringify(site));
    assert.equal((await call("POST", "devices", { as: MANAGER, body: { name: "n", site } })).status, 400);
    assert.equal((await call("PUT", "devices", { as: MANAGER, body: { query: { id: device.id }, update: { site } } })).status, 400);
    assert.equal((await call("POST", "devices/seek", { as: MANAGER, body: { criteria: { identity: randomUUID() }, initialValues: { name: "n", site } } })).status, 400);
  }
});

test("a site needs a name and a real time zone, anywhere in the world", async () => {
  for (const timezone of ["Asia/Kathmandu", "Pacific/Chatham", "America/St_Johns", "UTC"]) await make("sites", { name: timezone, timezone });
  const site = await make("sites", { name: "  Delta  ", timezone: "Africa/Cairo" });
  assert.equal(site.name, "Delta");
  for (const body of [{ name: "x" }, { timezone: "UTC" }, { name: "  ", timezone: "UTC" }, { name: "x", timezone: "Mars/Base" }, { name: "x", timezone: "" }, { name: 5, timezone: "UTC" }, { name: "x", timezone: "UTC", notes: 5 }, [{ name: "ok", timezone: "UTC" }, { name: "x" }]])
    assert.equal((await call("POST", "sites", { as: MANAGER, body })).status, 400, JSON.stringify(body));
  for (const update of [{ name: "" }, { timezone: "Nowhere" }, { timezone: null }]) {
    assert.equal((await call("PUT", `sites/${site.id}`, { as: MANAGER, body: update })).status, 400, JSON.stringify(update));
    assert.equal((await call("PUT", "sites", { as: MANAGER, body: { query: { id: site.id }, update } })).status, 400);
  }
  const renamed = await call("PUT", `sites/${site.id}`, { as: MANAGER, body: { name: "Nile delta" } });
  assert.deepEqual([renamed.json.name, renamed.json.timezone], ["Nile delta", "Africa/Cairo"]);
});

test("the live feed follows a device to its new site and name", async () => {
  const device = await createDevice();
  const heard = async () => (await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, payload: { a: 1 } }))).device;
  assert.equal((await heard()).site, null);
  const site = await make("sites", { name: "Ridge", timezone: "UTC" });
  await call("PUT", `devices/${device.id}`, { as: MANAGER, body: { site: site.id, name: "Renamed" } });
  assert.deepEqual([(await heard()).site, (await heard()).name], [site.id, "Renamed"]);
  await call("DELETE", `sites/${site.id}`, { as: MANAGER });
  assert.equal((await heard()).site, null);
});

test("what is forwarded doesn't change when a device is in a site", async () => {
  const site = await make("sites", { name: "Forwarding", timezone: "UTC" });
  const device = await createDevice();
  const topic = `Hy/Post/Reading/${device.identity}`;
  // A decoder may use the whole record of the device.
  const decoder = await make("decoders", { name: `all ${randomUUID()}`, codec: "return { device: context.device, message: JSON.parse(payload) };" });
  const template = await make("forwardtemplates", { name: "whole device", enabled: true, decoderIds: [decoder.id], targets: [] });
  await make("forwarders", {
    name: "f",
    topicPattern: "Hy/Post/Reading/+",
    owner: device.id,
    ownedBy: "device",
    enabled: true,
    template: template.id,
    targets: [{ kind: "mqtt", topicTemplate: "out/{device.identity}" }],
  });
  const sent = async () => {
    await takeCalls();
    await deviceMessage(topic, JSON.stringify({ device: device.identity, date: "2027-01-01T00:00:00Z", payload: { t: -9999 } }));
    const found = await until("the forwarded message", async () => (await takeCalls()).find((c) => c.what === "published" && c.detail.topic === `out/${device.identity}`));
    return found.detail.message;
  };
  const before = await sent();
  await call("PUT", `devices/${device.id}`, { as: MANAGER, body: { site: site.id } });
  const after = await sent();
  // Only the moment of the last change may differ.
  const plain = (text) => text.replace(/"updatedAt":"[^"]+"/, "");
  assert.match(before, /"t":-9999/);
  assert.equal(plain(after), plain(before));
});
