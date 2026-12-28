import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { ROLE, call, createDevice, deviceMessage, session, sign, sql, stack, takeCalls } from "./support/api.mjs";

const { VISITOR, MANAGER, ADMIN } = ROLE;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/;

const build = async (identity) => {
  const id = randomUUID();
  const zip = new JSZip();
  zip.file("firmware.bin", `firmware for ${identity}`);
  mkdirSync(join(stack.builds, id), { recursive: true });
  writeFileSync(join(stack.builds, id, `${identity}.zip`), await zip.generateAsync({ type: "nodebuffer" }));
  return id;
};
/** Starts a cloud update and gives what the device would receive. */
const startUpdate = async (identity, buildId) => {
  await takeCalls();
  const res = await call("POST", "devices/ota", { as: MANAGER, body: { deviceId: identity, buildId, host: stack.api } });
  assert.equal(res.status, 200, res.text);
  const sent = (await takeCalls()).find((c) => c.what === "published").detail;
  return { res, sent, order: JSON.parse(JSON.parse(sent.message).payload) };
};

test("a device downloads its firmware with the key it was sent", async () => {
  const { identity } = await createDevice();
  const buildId = await build(identity);
  const { order } = await startUpdate(identity, buildId);
  // This is the request the firmware makes: the path from the order, and its key.
  const path = order.url.replace("/api/v2/", "");
  const res = await call("GET", path, { as: order.token });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.text, `firmware for ${identity}`);
});

test("that key opens nothing else", async () => {
  const [mine, other] = [await createDevice(), await createDevice()];
  const [buildId, otherBuild] = [await build(mine.identity), await build(other.identity)];
  const { order } = await startUpdate(mine.identity, buildId);
  const as = order.token;
  for (const [method, path] of [
    ["GET", "devices"],
    ["GET", "devices/statistics"],
    ["GET", `certificates/download/${mine.identity}`],
    ["GET", `devices/artifacts/${mine.identity}/${buildId}`],
    ["GET", `devices/ota/${other.identity}/${otherBuild}`],
    ["GET", `devices/ota/${other.identity}/${buildId}`],
    ["GET", `devices/ota/${mine.identity}/${otherBuild}`],
    ["DELETE", `devices/${other.id}`],
    ["POST", "devicesconfig/publish"],
  ]) {
    const res = await call(method, path, { as, ...(method !== "GET" && { body: { topic: "x" } }) });
    assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
  }
  assert.ok(existsSync(join(stack.builds, otherBuild, `${other.identity}.zip`)), "the other build is still there");
});

test("a person's session, or a made-up key, doesn't download firmware", async () => {
  const { identity } = await createDevice();
  const buildId = await build(identity);
  const path = `devices/ota/${identity}/${buildId}`;
  for (const as of [session(MANAGER), session(ADMIN), sign({ uid: randomUUID(), name: "x" }), sign({ firmware: true }), sign({ firmware: {} })])
    assert.equal((await call("GET", path, { as })).status, 403);
  assert.equal((await call("GET", path)).status, 401);
});

test("the key reaches the device only: not the person, the saved record, the history or the live feed", async () => {
  const { identity } = await createDevice();
  const { res, sent } = await startUpdate(identity, await build(identity));
  assert.match(sent.message, JWT, "the device gets it");
  assert.doesNotMatch(res.text, JWT, "the answer");
  const list = await call("GET", "devicesconfig", { as: ADMIN, query: { where: { identity } } });
  assert.equal(list.json.length, 1);
  assert.doesNotMatch(list.text, JWT, "the list");

  // The server hears its own message back from MQTT.
  const passedOn = await deviceMessage(sent.topic, sent.message);
  assert.equal(typeof passedOn.message, "string");
  assert.doesNotMatch(passedOn.message, JWT, "the live feed");
  assert.match(passedOn.message, /signature/);
  let rows = [];
  for (let i = 0; i < 50 && !rows.length; i++) {
    rows = await sql("select payload::text from device_streams where topic = $1", [sent.topic]);
    if (!rows.length) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(rows.length, 1);
  const saved = Buffer.from(rows[0].payload.replace("\\x", ""), "hex").toString();
  assert.doesNotMatch(saved, JWT, "the history");
  assert.match(saved, /signature/);
});

test("other messages from a device are passed on unchanged", async () => {
  const { identity } = await createDevice();
  const message = JSON.stringify({ device: identity, payload: { note: sign({ a: 1 }) } });
  const passedOn = await deviceMessage(`Hy/Post/Reading/${identity}`, message);
  assert.equal(passedOn.message, message);
});

test("a build still gets the SSH key and the WiFi password", async () => {
  const repository = (await call("POST", "repositories", { as: ADMIN, body: { name: "r", url: "u", branch: "main", containerName: "c", buildPath: "b", sshKey: "ssh-for-builder", meta: {} } })).json;
  const profile = (await call("POST", "deviceprofiles", { as: ADMIN, body: { name: "p", script: "pass={config.wifi_pass}", configSchema: { wifi_pass: "string" }, defConfigSchema: { wifi_pass: "wifi-for-builder" }, repository: repository.id } })).json;
  const device = await createDevice({ profile: profile.id });
  await takeCalls();
  assert.equal((await call("POST", "devices/local-flash", { as: VISITOR, body: { device: device.id, config: {} } })).status, 403);
  const res = await call("POST", "devices/local-flash", { as: MANAGER, body: { device: device.id, config: {} } });
  assert.match(res.text, /Build complete/);
  const [{ detail }] = await takeCalls();
  assert.deepEqual(detail, { device: device.identity, sshKey: "ssh-for-builder", script: "pass=wifi-for-builder" });
});
