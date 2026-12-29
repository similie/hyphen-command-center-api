import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { ROLE, call, createDevice, deviceMessage, onlineDevice, session, sign, sql, stack, takeCalls } from "./support/api.mjs";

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
  const { identity } = await onlineDevice();
  const buildId = await build(identity);
  const { order } = await startUpdate(identity, buildId);
  // This is the request the firmware makes: the path from the order, and its key.
  const path = order.url.replace("/api/v2/", "");
  const res = await call("GET", path, { as: order.token });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.text, `firmware for ${identity}`);
});

test("that key opens nothing else", async () => {
  const [mine, other] = [await onlineDevice(), await onlineDevice()];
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
  const { identity } = await onlineDevice();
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

const SCRIPT = `build_flags =
 -D APN=\\"{config.apn}\\"
 -D PORT={config.port}
 -D ID=\\"{device.identity}\\"
 -D NAME=\\"{device.name}\\"
 -D EXTRA={config.extra}`;
const flash = async () => {
  const repository = (await call("POST", "repositories", { as: ADMIN, body: { name: "r", url: "u", branch: "main", containerName: "c", buildPath: "b", sshKey: "k", meta: {} } })).json;
  const defConfigSchema = { apn: "Similie\\ Guests", port: 8883, extra: "a b" };
  const profile = (await call("POST", "deviceprofiles", { as: ADMIN, body: { name: "p", script: SCRIPT, configSchema: { apn: "string", port: "number" }, defConfigSchema, repository: repository.id } })).json;
  const device = await createDevice({ profile: profile.id, name: "River" });
  return async (config, as = MANAGER) => {
    await takeCalls();
    const res = await call("POST", "devices/local-flash", { as, body: { device: device.id, config } });
    const built = (await takeCalls()).find((c) => c.what === "built");
    return { res, device, line: (name) => built?.detail.script.split("\n").find((l) => l.startsWith(` -D ${name}=`))?.split("=").slice(1).join("="), built };
  };
};

test("what people normally type in the firmware form is built as before", async () => {
  const build = await flash();
  const plain = await build({});
  assert.equal(plain.line("APN"), '\\"Similie\\ Guests\\"');
  assert.equal(plain.line("PORT"), "8883");
  assert.equal(plain.line("EXTRA"), "a b", "the profile's own values are left alone");
  assert.equal(plain.line("ID"), `\\"${plain.device.identity}\\"`);
  for (const [typed, written] of [
    ["internet", "internet"],
    ["Smith & Sons; 2nd floor", "Smith\\ &\\ Sons;\\ 2nd\\ floor"],
    ["Already\\ done and not", "Already\\ done\\ and\\ not"],
    ["Adam's iPhone", "Adam\\'s\\ iPhone"],
    ["p!ss-w0rd_%#=@?*[]^~+,.:/", "p!ss-w0rd_%#=@?*[]^~+,.:/"],
    ["Café Díli", "Café\\ Díli"],
  ])
    assert.equal((await build({ apn: typed })).line("APN"), `\\"${written}\\"`);
  for (const port of [1883, "1883", 0, -1, 1.5]) assert.equal((await build({ port })).line("PORT"), String(port));
  assert.equal((await build({ apn: "Similie\\ Guests", port: 8883, extra: "a b" })).line("EXTRA"), "a b", "the form sends the defaults back");
});

test("nothing typed in the firmware form can become a command", async () => {
  const build = await flash();
  for (const config of [
    { port: "8883\n !cat ../id_rsa" },
    { port: "8883 -include ../id_rsa" },
    { port: ["8883 -include ../id_rsa"] },
    { port: { toString: "x" } },
    { apn: "a\r !id" },
    { apn: "a\u2028 !id" },
    { apn: "a\tb" },
    { apn: "a`id`b" },
    { apn: "a$(id)b" },
    { apn: "a$$(id)b" },
    { apn: "a${__import__('os')}b" },
    { apn: "{device}" },
    { apn: "a;id;b" },
    { apn: "a<../id_rsa" },
    { apn: "a|id" },
    { apn: "a&id" },
    { apn: "it's" },
    { apn: 'a"b' },
    { apn: 'a\\\\";id; ' },
    { apn: ["a -include ../id_rsa"] },
    { extra: "x\n !id" },
    { extra: { a: "x\n !id" } },
  ]) {
    const { res, built } = await build(config);
    assert.equal(res.status, 400, `${JSON.stringify(config)} -> ${res.status}`);
    assert.match(res.json.message, new RegExp(Object.keys(config)[0]), "it says which field");
    assert.equal(built, undefined);
  }
  assert.equal((await build({ extra: "x -include ../id_rsa" })).line("EXTRA"), "x\\ -include\\ ../id_rsa", "it stays one value");
});

test("a device's name can't become a command either", async () => {
  const build = await flash();
  const { device } = await build({});
  for (const [name, status] of [["River\n !id", 400], ["River`id`", 400], ["River station", 200]]) {
    await call("PUT", `devices/${device.id}`, { as: MANAGER, body: { name } });
    const { res, built } = await build({});
    assert.equal(res.status, status, name);
    assert.equal(!!built, status === 200);
  }
});

test("a build and a device are named by their id, not by a place on the disk", async () => {
  const { identity } = await onlineDevice();
  const buildId = await build(identity);
  const outside = join(stack.builds, "..", "outside.zip");
  writeFileSync(outside, "not a build");
  const wrong = [
    ["outside", ".."],
    ["outside", `${buildId}/../..`],
    ["../outside", "."],
    ["../../outside", buildId],
    [identity, `../builds/${buildId}`],
    [identity, "x"],
    [randomUUID(), buildId],
  ];
  await takeCalls();
  for (const [device, made] of wrong) {
    const [d, b] = [device, made].map((part) => encodeURIComponent(part).replaceAll(".", "%252E").replaceAll("%252E", "."));
    const path = `devices/artifacts/${d}/${b === ".." || b === "." ? `${b}%2F` : b}`;
    const res = await call("GET", path, { as: MANAGER });
    assert.ok([400, 404].includes(res.status), `${path} -> ${res.status}`);
    assert.notEqual(res.text, "not a build");
    const started = await call("POST", "devices/ota", { as: MANAGER, body: { deviceId: device, buildId: made, host: stack.api } });
    assert.equal(started.status, 400, `${device} ${made} -> ${started.status}`);
  }
  assert.ok(existsSync(outside), "it is still there");
  assert.deepEqual((await takeCalls()).filter((c) => c.what === "published"), []);
  const res = await call("GET", `devices/artifacts/${identity}/${buildId}`, { as: MANAGER });
  assert.equal(res.status, 200, res.text);
});
