import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import JSZip from "jszip";
import { ROLE, call, createDevice, deviceMessage, dropOldBuilds, onlineDevice, session, sign, sql, stack, takeCalls, until } from "./support/api.mjs";

const { VISITOR, MANAGER, ADMIN } = ROLE;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/;

const zipOf = (build, identity) => join(stack.builds, build, `${identity}.zip`);
const build = async (identity, firmware = `firmware for ${identity}`) => {
  const id = randomUUID();
  const zip = new JSZip();
  zip.file("bootloader.bin", "something else");
  zip.file("firmware.bin", firmware);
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

// ---------- a download that breaks off
const SIZE = 300_000;
const bigUpdate = async () => {
  const { identity } = await onlineDevice();
  const data = randomBytes(SIZE);
  const buildId = await build(identity, data);
  const { order } = await startUpdate(identity, buildId);
  const path = order.url.replace("/api/v2/", "");
  const load = (range) => call("GET", path, { as: order.token, headers: range === undefined ? {} : { range } });
  return { identity, data, buildId, order, path, load };
};

test("a device gets the rest of its firmware, from the byte it asks for", async () => {
  const { data, load } = await bigUpdate();
  const whole = await load();
  assert.equal(whole.status, 200);
  assert.deepEqual(whole.buffer, data);
  assert.equal(whole.headers.get("content-length"), String(SIZE));
  assert.equal(whole.headers.get("content-range"), null);
  for (const from of [0, 1, 65_536, 70_001, SIZE - 1]) {
    const rest = await load(`bytes=${from}-`);
    assert.equal(rest.status, 206, `from ${from}`);
    assert.equal(rest.headers.get("content-range"), `bytes ${from}-${SIZE - 1}/${SIZE}`);
    assert.equal(rest.headers.get("content-length"), String(SIZE - from));
    assert.ok(rest.buffer.equals(data.subarray(from)), `from ${from}`);
  }
});

test("a place behind the end is refused, and what makes no sense gets the whole file", async () => {
  const { data, load } = await bigUpdate();
  for (const from of [SIZE, SIZE + 1, 9_999_999_999]) {
    const res = await load(`bytes=${from}-`);
    assert.equal(res.status, 416, `from ${from}`);
    assert.equal(res.headers.get("content-range"), `bytes */${SIZE}`);
  }
  for (const range of ["bytes=5-10", "bytes=-5", "bytes=1-,7-", "bytes=99999999999-", "bytes=", "lines=5-", "bytes=0x10-"]) {
    const res = await load(range);
    assert.equal(res.status, 200, range);
    assert.ok(res.buffer.equals(data), range);
  }
});

test("the rest needs the same key as the whole", async () => {
  const [mine, other] = [await bigUpdate(), await bigUpdate()];
  const headers = { range: "bytes=1000-" };
  assert.equal((await call("GET", other.path, { as: mine.order.token, headers })).status, 403);
  assert.equal((await call("GET", other.path, { as: ADMIN, headers })).status, 403);
  assert.equal((await call("GET", other.path, { headers })).status, 401);
});

test("after a connection that broke off in the middle, both halves make the whole", async () => {
  const { data, order, path, load } = await bigUpdate();
  const first = await new Promise((resolve, reject) => {
    const pieces = [];
    const req = get(stack.api + path, { headers: { authentication: `Bearer ${order.token}` } }, (res) => {
      res.on("data", (piece) => {
        pieces.push(piece);
        if (Buffer.concat(pieces).length > 100_000) req.destroy();
      });
      res.on("close", () => resolve(Buffer.concat(pieces)));
    });
    req.on("error", (error) => error.code !== "ECONNRESET" && reject(error));
  });
  assert.ok(first.length > 100_000 && first.length < SIZE, `${first.length} bytes`);
  const rest = await load(`bytes=${first.length}-`);
  assert.equal(rest.status, 206);
  assert.ok(Buffer.concat([first, rest.buffer]).equals(data));
});

test("the key lasts for a long update, and the order reaches a device for a quarter of an hour", async () => {
  const { identity, order } = await bigUpdate();
  const { iat, exp } = JSON.parse(Buffer.from(order.token.split(".")[1], "base64url").toString());
  assert.equal(exp - iat, 90 * 60);
  const [{ until: end }] = await sql(`select meta->>'until' as "until" from device_config where identity = $1`, [identity]);
  assert.ok(Math.abs(Date.parse(end) - Date.now() - 15 * 60_000) < 20_000, end);
});

test("a build goes when its device runs it, and only then", async () => {
  const [mine, other] = [await bigUpdate(), await bigUpdate()];
  const there = ({ buildId, identity }) => existsSync(zipOf(buildId, identity));
  const say = ({ identity }, content) => deviceMessage(`Hy/Config/OTA/ack/${identity}`, JSON.stringify(content));
  await mine.load();
  for (const content of [
    { status: "started" },
    { status: "failed", code: 500, error: "The connection was lost" },
    { status: "complete" },
    { status: "complete", build: "unknown" },
    { status: "complete", build: `../${mine.buildId}` },
    { status: "complete", build: other.buildId },
  ])
    await say(mine, content);
  assert.ok(there(mine) && there(other));
  await say(mine, { status: "complete", build: mine.buildId });
  await until("the build is gone", async () => !there(mine));
  assert.ok(there(other), "the one of the other device stays");
  assert.equal((await mine.load("bytes=5-")).status, 406);
});

test("builds that nobody needs any more are removed with the key inside them", async () => {
  const longAgo = (path, minutes) => utimesSync(path, ...Array(2).fill(new Date(Date.now() - minutes * 60_000)));
  const { identity } = await onlineDevice();
  const made = async (minutes) => {
    const id = await build(identity);
    longAgo(zipOf(id, identity), minutes);
    longAgo(join(stack.builds, id), minutes);
    return id;
  };
  const [forgotten, younger, ordered] = [await made(100), await made(80), await made(100)];
  const [empty, running] = [randomUUID(), randomUUID()];
  for (const id of [empty, running, "not-a-build"]) mkdirSync(join(stack.builds, id), { recursive: true });
  for (const name of [empty, "not-a-build"]) longAgo(join(stack.builds, name), 100);
  await startUpdate(identity, ordered);

  await dropOldBuilds();
  const there = (name) => existsSync(join(stack.builds, name));
  assert.deepEqual([forgotten, empty].map(there), [false, false]);
  assert.deepEqual([younger, ordered, running, "not-a-build"].map(there), [true, true, true, true]);
});
