// The finished firmware: where it comes from, and how a board gets it with what belongs to it.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, createVerify, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { byVersion } from "../src/services/firmware/package.ts";
import { makeKey, pack as packAny, readOwn, table } from "./support/firmware.mjs";
import { ROLE, call, createDevice, deviceMessage, lookForFirmware, make, onlineDevice, secretKey, session, sql, stack, takeCalls, until } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const BOARD = "t-pcie-sim7600";
const pack = (values = {}) => packAny({ key: stack.firmwareKey, ...values, files: { "partitions.bin": table(0x790000, 0x870000), "boot_app0.bin": "choice", ...values.files } });
const load = async (file, as = USER_MANAGER) => {
  const res = await fetch(`${stack.api}firmware/file`, {
    method: "POST",
    headers: { authentication: `Bearer ${session(as)}`, "content-type": "application/octet-stream" },
    body: typeof file === "string" || Buffer.isBuffer(file) ? file : JSON.stringify(file),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
};
const list = async (as = MANAGER) => (await call("GET", "firmware/versions", { as })).json;
const versions = async () => (await list()).versions.map(({ version, board }) => `${version} ${board}`);
const empty = () => sql("delete from firmware");
const refused = (res, reason) => assert.deepEqual([res.status, reason.test(res.json?.message)], [400, true], res.text);

const SCRIPT = [
  ' -D CELLULAR_APN=\\"{config.apn}\\"',
  ' -D GSM_SIM_PIN=\\"{config.sim_pin}\\"',
  " -D CONNECTION_TYPE={config.connection_type}",
  ' -D MQTT_IOT_ENDPOINT=\\"{config.server}\\"',
  " -D MQTT_IOT_PORT={config.port} ",
  ' -D DEVICE_PUBLIC_ID=\\"{device.identity}\\"',
  ' -D DEFAULT_WIFI_SSID=\\"{config.wifi_ssid}\\"',
  ' -D DEFAULT_WIFI_PASS=\\"{config.wifi_pass}\\"',
  " -D HYPHEN_WIFI_AP_ENABLE={config.own_wifi}",
  ' -D MQTT_TOPIC_BASE=\\"Hy/\\"',
].join("\n");
const SCHEMA = { apn: "string", sim_pin: "password", connection_type: "number", server: "string", port: "number", wifi_ssid: "string", wifi_pass: "password", own_wifi: "boolean" };
const DEFAULTS = { apn: "internet", sim_pin: "", connection_type: 0, server: "broker.example.test", port: 8883, wifi_ssid: "Main\\ Office", wifi_pass: "office-pass", own_wifi: false };
const newProfile = async (values = {}) => {
  const repository = await make("repositories", { name: "r", url: "u", branch: "main", containerName: "c", buildPath: "b", sshKey: "k", meta: {} });
  return make("deviceprofiles", { name: "p", script: SCRIPT, configSchema: SCHEMA, defConfigSchema: DEFAULTS, repository: repository.id, firmware: BOARD, ...values });
};
/** The last heartbeat counts, so this one has to be stored after all before it. */
const beat = async (identity, sys) => {
  const beats = (values) => sql("select 1 from heartbeat where device = $1 and ($2::text is null or sys->>'mark' = $2)", [identity, values]);
  await until("the heartbeat before it is stored", async () => (await beats(null)).length);
  const mark = randomUUID();
  await deviceMessage(`Hy/Post/Heartbeat/${identity}`, JSON.stringify({ device: identity, sys: { ...sys, mark } }));
  await until("the heartbeat is stored", async () => (await beats(mark)).length);
};
/** A board that runs HyphenOS 0.2.0 or later. */
const newBoard = async (values) => {
  const profile = await newProfile(values);
  const device = await onlineDevice({ profile: profile.id, name: "River" });
  await beat(device.identity, { own: true, signed: false });
  return device;
};
/** An order as the board reads it: only when its own key signed it. */
const received = async (device, sent) => {
  const [{ key }] = await sql("select key from certificate where identity = $1", [device.identity]);
  const { payload, signature } = JSON.parse(sent.message);
  const ours = createVerify("sha256").update(payload).verify(createPublicKey(createPrivateKey(key)), signature, "base64");
  assert.ok(ours, "signed with the key of the board");
  return JSON.parse(payload);
};

describe("finished firmware", { concurrency: 1 }, () => {
  before(empty);

  test("versions are sorted as people count, not as letters", () => {
    assert.deepEqual(["0.9.0", "0.10.0", "0.10.0-rc2", "0.10.0-rc10", "1.0", "0.10.1"].sort(byVersion), ["1.0", "0.10.1", "0.10.0", "0.10.0-rc10", "0.10.0-rc2", "0.9.0"]);
  });

  test("a file is taken from a person who manages profiles, when it is signed", async () => {
    for (const [as, status] of [[VISITOR, 403], [MANAGER, 403], [USER_MANAGER, 200]]) assert.equal((await load(pack(), as)).status, status);
    const { versions: [one, ...more], from } = await list();
    assert.deepEqual(more, []);
    assert.match(from, /\/repos\/somebody\/firmware$/);
    assert.deepEqual([one.software, one.version, one.board, one.size, one.source, one.by], ["hyphen-os", "0.2.0", BOARD, 12, "file", "Role 4"]);
    assert.equal(one.package, undefined, "the list stays short");
    assert.equal((await call("GET", "firmware/versions", { as: VISITOR })).status, 403);

    refused(await load(pack({ key: makeKey(), version: "0.3.0" })), /isn't signed with a key that this Hyphen trusts/);
    refused(await load("no firmware"), /This is no firmware file/);
    refused(await load(Buffer.alloc(17 * 1024 * 1024, 0x20)), /too big/);
    assert.deepEqual(await versions(), [`0.2.0 ${BOARD}`]);
  });

  test("one of 3 MB arrives whole, and a version never changes what it is", async () => {
    const files = { "firmware.bin": Buffer.alloc(2_278_112, 7) };
    assert.equal((await load(pack({ version: "0.2.1", files }))).json.size, 2_278_112);
    assert.equal((await load(pack({ version: "0.2.1", files }))).status, 200, "the same file again does no harm");
    refused(await load(pack({ version: "0.2.1" })), /another hyphen-os 0\.2\.1/);
    const { versions: [newest] } = await list();
    assert.equal((await call("DELETE", `firmware/versions/${newest.id}`, { as: MANAGER })).status, 403);
    assert.equal((await call("DELETE", `firmware/versions/${newest.id}`, { as: USER_MANAGER })).status, 200);
    assert.deepEqual(await versions(), [`0.2.0 ${BOARD}`]);
    assert.equal((await load(pack({ version: "0.2.1" }))).json.size, 12, "then another one can take its name");
    refused(await call("DELETE", "firmware/versions/0", { as: ADMIN }), /no such firmware/);
  });
});

describe("new versions", { concurrency: 1 }, () => {
  let releases = [];
  let files = {};
  let asked = [];
  const github = createServer((req, res) => {
    asked.push(req.url);
    if (req.url === "/repos/somebody/firmware/releases?per_page=30") return res.end(JSON.stringify(releases));
    const file = files[req.url];
    return file ? res.end(JSON.stringify(file)) : res.writeHead(404).end();
  });
  const release = (version, { board = BOARD, file = pack({ version, board }), ...rest } = {}) => {
    const name = `hyphen-os-${version}-${board}.json`;
    files[`/${name}`] = file;
    const url = (path) => `http://127.0.0.1:${stack.releases}/${path}`;
    return { tag_name: `v${version}`, draft: false, prerelease: false, assets: [{ name: "firmware.bin", browser_download_url: url("firmware.bin") }, { name, browser_download_url: url(name) }], ...rest };
  };
  const look = () => call("POST", "firmware/look", { as: USER_MANAGER });
  before(async () => {
    await empty();
    await new Promise((done) => github.listen(stack.releases, "127.0.0.1", done));
  });
  after(() => github.close());

  test("the newest of each kind of board is fetched once", async () => {
    assert.equal((await call("POST", "firmware/look", { as: MANAGER })).status, 403);
    releases = [release("0.9.0"), release("0.10.0"), release("0.11.0", { prerelease: true }), release("0.3.0", { board: "other-board" }), { tag_name: "v9", assets: [{ name: "notes.json" }] }, {}];
    const { json } = await look();
    assert.deepEqual(json.versions.map(({ version, board, source, by }) => [version, board, source, by]), [["0.3.0", "other-board", "web", null], ["0.10.0", BOARD, "web", null]]);
    assert.ok(Date.now() - Date.parse(json.looked.at) < 5000 && !json.looked.problem);
    asked = [];
    await lookForFirmware();
    assert.deepEqual(asked, ["/repos/somebody/firmware/releases?per_page=30"], "what is here isn't fetched again");
  });

  test("one that somebody removed only comes back when somebody asks", async () => {
    const { id } = (await list()).versions.find(({ board }) => board === BOARD);
    await call("DELETE", `firmware/versions/${id}`, { as: USER_MANAGER });
    await lookForFirmware();
    assert.deepEqual(await versions(), ["0.3.0 other-board"]);
    await look();
    assert.deepEqual(await versions(), ["0.3.0 other-board", `0.10.0 ${BOARD}`]);
  });

  test("one with another signature is left where it is, and the others still come", async () => {
    releases = [release("0.12.0", { file: pack({ key: makeKey(), version: "0.12.0" }) }), release("0.4.0", { board: "other-board" })];
    const { json } = await look();
    assert.match(json.looked.problem, new RegExp(`hyphen-os 0\\.12\\.0 for ${BOARD}: It isn't signed`));
    assert.deepEqual(await versions(), ["0.4.0 other-board", "0.3.0 other-board", `0.10.0 ${BOARD}`]);
  });

  test("without a connection people read why, and keep what they have", async () => {
    files = {};
    releases = [{ ...release("0.13.0"), assets: [{ name: `hyphen-os-0.13.0-${BOARD}.json`, browser_download_url: `http://127.0.0.1:${stack.releases}/gone` }] }];
    assert.match((await look()).json.looked.problem, /answered with 404/);
    releases = { message: "slow down" };
    assert.match((await look()).json.looked.problem, /wasn't a list/);
    github.closeAllConnections();
    await new Promise((done) => github.close(done));
    const { json } = await look();
    assert.match(json.looked.problem, /can't be reached/);
    assert.equal(json.versions.length, 3);
  });
});

describe("a board", { concurrency: 1 }, () => {
  let firmware, other;
  before(async () => {
    await empty();
    firmware = (await load(pack({ files: { "firmware.bin": Buffer.alloc(200_000, 9) } }))).json.id;
    other = (await load(pack({ board: "other-board" }))).json.id;
  });
  const filesFor = (id, device, config, as = MANAGER) => call("POST", `firmware/versions/${id}/board/${device}`, { as, body: { config } });
  const update = (device, id = firmware) => call("POST", "devices/ota", { as: MANAGER, body: { deviceId: device.identity, firmware: id, host: stack.api } });

  test("a profile names its kind of board, or none", async () => {
    const { id, firmware: kind } = await newProfile();
    assert.equal(kind, BOARD);
    const change = (value) => call("PUT", `deviceprofiles/${id}`, { as: USER_MANAGER, body: { firmware: value } });
    refused(await change("no board/../x"), /can't be a kind of board/);
    assert.equal((await change("")).json.firmware, null);
    assert.equal((await newProfile({ firmware: undefined })).firmware, null);
  });

  test("gets the same firmware as all others over USB, and its own part beside it", async () => {
    const profile = await newProfile();
    const device = await createDevice({ profile: profile.id });
    await call("PUT", `buildsettings/device/${device.id}`, { as: MANAGER, body: { values: { wifi_ssid: "River House", own_wifi: true } } });
    const res = await filesFor(firmware, device.id, { wifi_pass: "typed just now" });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.files.map(({ name, address }) => [name, address]), [["bootloader.bin", 0x1000], ["partitions.bin", 0x8000], ["boot_app0.bin", 0xe000], ["firmware.bin", 0x10000], ["settings", 0xff8000]]);
    const [{ key, cert, ca }] = await sql("select key, cert, ca from certificate where identity = $1", [device.identity]);
    const area = Buffer.from(res.json.files.at(-1).data, "base64");
    assert.equal(area.length, 0x8000);
    assert.deepEqual(readOwn(area), {
      id: device.identity, ca, cert, key,
      apn: "internet", sim_pin: "", connection: "0", broker: "broker.example.test", port: "8883", topics: "Hy/",
      wifi_ssid: "River House", wifi_pass: "typed just now", ap: "1",
    });
    assert.deepEqual(readOwn(area.subarray(0x4000)), readOwn(area), "twice");
    const [plain] = (await filesFor(firmware, (await createDevice({ profile: profile.id })).id)).json.files.slice(-1);
    assert.equal(readOwn(Buffer.from(plain.data, "base64")).wifi_ssid, "Main Office", "as the profile says, without the signs a build needs");
  });

  test("those files hold its key, so only who may flash gets them, and nothing keeps them", async () => {
    const device = await createDevice({ profile: (await newProfile()).id });
    assert.equal((await filesFor(firmware, device.id, {}, VISITOR)).status, 403);
    assert.equal((await call("POST", `firmware/versions/${firmware}/board/${device.id}`, { body: {} })).status, 401);
    const res = await fetch(`${stack.api}firmware/versions/${firmware}/board/${device.id}`, { method: "POST", headers: { authentication: `Bearer ${session(MANAGER)}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(res.headers.get("cache-control"), "no-store");
    await res.arrayBuffer();
  });

  test("people read why a board can't have it", async () => {
    const device = await createDevice({ profile: (await newProfile()).id });
    refused(await filesFor(other, device.id), /another kind of board/);
    refused(await filesFor("0", device.id), /no such firmware/);
    refused(await filesFor(firmware, firmware), /no such device/);
    const own = await createDevice({ profile: (await newProfile({ firmware: null })).id });
    refused(await filesFor(firmware, own.id), /another kind of board/);
    const nowhere = await createDevice({ profile: (await newProfile({ script: ' -D CELLULAR_APN=\\"x\\"' })).id });
    refused(await filesFor(firmware, nowhere.id), /doesn't say which server/);
    const named = await createDevice({ profile: (await newProfile({ script: SCRIPT.replace("{config.connection_type}", "WIFI_ONLY") })).id });
    refused(await filesFor(firmware, named.id), /"WIFI_ONLY" can't be the connection/);
  });

  test("gets an order with the signature over the air, and then the firmware itself", async () => {
    const device = await newBoard();
    await takeCalls();
    const res = await update(device);
    assert.equal(res.status, 200, res.text);
    const sent = (await takeCalls()).find((c) => c.what === "published").detail;
    const order = await received(device, sent);
    const [{ signed, signature }] = await sql("select signed, signature from firmware where id = $1", [firmware]);
    assert.deepEqual([order.file, order.fileSignature, order.build], [signed, signature, firmware]);
    assert.ok(Buffer.byteLength(sent.message) + sent.topic.length < 2048, "a board reads no more at once");
    const path = order.url.replace("/api/v2/", "");
    const file = await call("GET", path, { as: order.token });
    assert.equal(file.status, 200, file.text);
    assert.deepEqual(file.buffer, Buffer.alloc(200_000, 9));
    const rest = await call("GET", path, { as: order.token, headers: { range: "bytes=150000-" } });
    assert.equal(rest.status, 206, "after a connection that broke off");
    assert.deepEqual(rest.buffer, Buffer.alloc(50_000, 9));
    assert.equal(rest.headers.get("content-range"), "bytes 150000-199999/200000");
    assert.equal((await call("GET", path, { as: MANAGER })).status, 403, "only with the key from the order");
  });

  test("an older one is never sent something it can't start with", async () => {
    const device = await onlineDevice({ profile: (await newProfile()).id });
    await takeCalls();
    refused(await update(device), /one more build of its own/);
    await beat(device.identity, { own: false });
    refused(await update(device), /one more build of its own/);
    await beat(device.identity, { own: true });
    refused(await update(device, other), /another kind of board/);
    assert.deepEqual((await takeCalls()).filter((c) => c.what === "published" && c.detail.topic.includes("otaUpdate")), []);
    assert.equal((await update(device)).status, 200);
  });
});

describe("an APN set with the app", { concurrency: 1 }, () => {
  const MINUTE = 60_000;
  const visit = async (device, calls, { minutesAgo = 5, id = randomUUID() } = {}) => {
    const res = await call("POST", "visits/record", {
      as: MANAGER,
      body: {
        id,
        device: device.id,
        startedAt: new Date(Date.now() - (minutesAgo + 10) * MINUTE).toISOString(),
        endedAt: new Date(Date.now() - minutesAgo * MINUTE).toISOString(),
        checks: { ready: false, status: {}, readings: [] },
        changes: calls.map(([value, answer, name = "setApn"]) => ({ kind: "call", name, value, answer })),
      },
    });
    assert.equal(res.status, 200, res.text);
  };
  const own = async (device) => (await call("GET", `buildsettings/device/${device.id}`, { as: MANAGER })).json.settings.map(({ key, value, by }) => [key, value, by]);
  const keep = (device, values) => call("PUT", `buildsettings/device/${device.id}`, { as: MANAGER, body: { values } });

  test("counts for the next flash once the device says that it uses it", async () => {
    const device = await newBoard();
    await visit(device, [["simbase ", "1"]]);
    await beat(device.identity, { own: true, apn: "internet" });
    await beat(device.identity, { own: true, apn: "simbase", set: "apn-1f2e trial" });
    assert.deepEqual(await own(device), [], "not while it tries it");
    await beat(device.identity, { own: true, apn: "simbase", set: "apn-1f2e kept" });
    await until("it is kept", async () => (await own(device)).length === 1);
    assert.deepEqual(await own(device), [["apn", "simbase", "Role 3"]]);

    // Every heartbeat says it again, which must not undo what somebody sets here.
    await keep(device, { apn: "newer" });
    await beat(device.identity, { own: true, apn: "simbase", set: "apn-1f2e kept" });
    assert.deepEqual((await own(device))[0].slice(0, 2), ["apn", "newer"]);
  });

  test("also when the visit arrives after the heartbeat, and only once", async () => {
    const device = await newBoard();
    await beat(device.identity, { own: true, apn: "simbase", set: "apn-9 kept" });
    const id = randomUUID();
    await visit(device, [["simbase", "1"]], { id });
    assert.deepEqual((await own(device)).map(([, value]) => value), ["simbase"]);
    await keep(device, { apn: null });
    // A phone that missed the answer sends it again.
    await visit(device, [["simbase", "1"]], { id });
    assert.deepEqual(await own(device), []);
  });

  test("never when the device refused it, went back, or has another one", async () => {
    const device = await newBoard();
    await visit(device, [["typo", "1"], ["simbase", "-3"], ["simbase", "1", "setSimPin"]]);
    await beat(device.identity, { own: true, apn: "simbase", set: "apn-2 kept" });
    await beat(device.identity, { own: true, apn: "internet", set: "apn-3 back offline" });
    await beat(device.identity, { own: true });
    assert.deepEqual(await own(device), []);
  });

  test("gives way to what somebody set in Command Center after the visit", async () => {
    const device = await newBoard();
    await keep(device, { apn: "later" });
    await visit(device, [["simbase", "1"]], { minutesAgo: 60 });
    await beat(device.identity, { own: true, apn: "simbase" });
    await beat(device.identity, { own: true, apn: "simbase" });
    assert.deepEqual((await own(device)).map(([, value]) => value), ["later"]);
  });

  test("the same as in the profile goes back to the profile", async () => {
    const device = await newBoard();
    const { defConfigSchema } = (await call("GET", `deviceprofiles/${device.profile}`, { as: MANAGER })).json;
    await keep(device, { apn: "simbase" });
    await visit(device, [[defConfigSchema.apn, "1"]], { minutesAgo: -1 });
    await beat(device.identity, { own: true, apn: defConfigSchema.apn });
    await until("the profile counts again", async () => !(await own(device)).length);
  });
});

describe("other settings over the air", { concurrency: 1 }, () => {
  const change = (device, values, as = MANAGER) => call("POST", "devices/settings", { as, body: { deviceId: device.identity, values } });
  const kept = async (device) => (await call("GET", `buildsettings/device/${device.id}`, { as: MANAGER })).json.settings.map(({ key, value, secret, by }) => [key, secret ? "secret" : value, by]);
  const orderOf = async (device) => {
    const sent = (await takeCalls()).find((c) => c.what === "published" && c.detail.topic.includes("/changeSettings/"))?.detail;
    return { sent, ...(sent && (await received(device, sent))) };
  };

  test("reach the board with its own names, and count from the moment it keeps them", async () => {
    const device = await newBoard();
    await takeCalls();
    const res = await change(device, { wifi_ssid: "River House", wifi_pass: "sea view's 1", connection_type: 1 });
    assert.equal(res.status, 200, res.text);
    const { sent, order, values, device: id } = await orderOf(device);
    assert.deepEqual([id, values], [device.identity, { wifi_ssid: "River House", wifi_pass: "sea view's 1", connection: "1" }]);
    assert.equal(order, res.json.id);
    assert.ok(Buffer.byteLength(sent.message) + sent.topic.length < 2048);

    // Nobody else sees the password: not in the answer, the record, the history or the live feed.
    const list = await call("GET", "devicesconfig", { as: ADMIN, query: { where: { identity: device.identity } } });
    const passedOn = await deviceMessage(sent.topic, sent.message);
    const stored = await until("the order is in the history", async () => (await sql("select payload::text from device_streams where topic = $1", [sent.topic]))[0]);
    for (const text of [res.text, list.text, passedOn.message, Buffer.from(stored.payload.replace("\\x", ""), "hex").toString()]) assert.doesNotMatch(text, /sea view|River House/);

    await beat(device.identity, { own: true, set: `${order} trial` });
    assert.deepEqual(await kept(device), [], "not while it tries them");
    await beat(device.identity, { own: true, set: `${order} kept` });
    await until("they are kept", async () => (await kept(device)).length === 3);
    assert.deepEqual(await kept(device), [["connection_type", 1, "Role 3"], ["wifi_pass", "secret", "Role 3"], ["wifi_ssid", "River House", "Role 3"]]);

    // Somebody changes one for the next build. The old news in every heartbeat must not undo that.
    await call("PUT", `buildsettings/device/${device.id}`, { as: MANAGER, body: { values: { wifi_ssid: "Newer" } } });
    await beat(device.identity, { own: true, set: `${order} kept` });
    assert.equal((await kept(device)).at(-1)[1], "Newer");
  });

  test("are forgotten when the board went back, or when somebody else says it", async () => {
    const [device, stranger] = [await newBoard(), await newBoard()];
    await takeCalls();
    await change(device, { apn: "wrong" });
    const { order } = await orderOf(device);
    await beat(stranger.identity, { own: true, set: `${order} kept` });
    assert.deepEqual([await kept(device), await kept(stranger)], [[], []]);
    await beat(device.identity, { own: true, set: `${order} back offline` });
    await beat(device.identity, { own: true, set: `${order} kept` });
    assert.deepEqual(await kept(device), []);
  });

  test("people see which ones can change", async () => {
    const device = await newBoard();
    const ask = (identity, as = MANAGER) => call("GET", `devices/settings/${identity}`, { as });
    assert.deepEqual((await ask(device.identity)).json, { apn: "apn", connection_type: "connection", wifi_ssid: "wifi_ssid", wifi_pass: "wifi_pass", own_wifi: "ap" });
    assert.equal((await ask(device.identity, VISITOR)).status, 403);
    refused(await ask("nobody"), /no such device/);
    assert.deepEqual((await ask((await createDevice()).identity)).json, {}, "without a profile");
  });

  test("can go back to what the profile says", async () => {
    const device = await newBoard();
    await call("PUT", `buildsettings/device/${device.id}`, { as: MANAGER, body: { values: { wifi_ssid: "Old", apn: "mine" } } });
    await takeCalls();
    assert.equal((await change(device, { wifi_ssid: null })).status, 200);
    const { order, values } = await orderOf(device);
    assert.deepEqual(values, { wifi_ssid: "Main Office" });
    await beat(device.identity, { own: true, set: `${order} kept unused` });
    await until("it is gone", async () => (await kept(device)).length === 1);
    assert.deepEqual((await kept(device)).map(([key]) => key), ["apn"]);
  });

  test("a refusal of the board is no success", async () => {
    const device = await newBoard();
    const { status, json: { id } } = await change(device, { apn: "other" });
    assert.equal(status, 200);
    await deviceMessage(`Hy/Post/Function/Result/${device.identity}/changeSettings/${id}`, JSON.stringify({ id: device.identity, request: id, value: -3 }));
    const { state, meta } = await until("the answer is there", async () => (await sql("select state, meta from device_config where id = $1 and state <> 0", [id]))[0]);
    assert.deepEqual([state, meta.reason], [-1, "The device is still trying other settings or new firmware"]);
  });

  test("what could cut it off for good, or can't work, never leaves", async () => {
    const device = await newBoard();
    await takeCalls();
    for (const [values, reason] of [
      [{ sim_pin: "1234" }, /sim_pin can't change over the air/],
      [{ server: "elsewhere" }, /server can't change over the air/],
      [{ port: 1 }, /port can't change over the air/],
      [{ nonsense: 1 }, /can't change over the air/],
      [{ __proto__: null, constructor: "x" }, /can't change over the air/],
      [{ wifi_pass: "short" }, /8 to 64/],
      [{ wifi_ssid: "x".repeat(33) }, /1 to 32/],
      [{ wifi_ssid: "" }, /1 to 32/],
      [{ connection_type: 4 }, /0 to 3/],
      [{ connection_type: "x" }, /number/],
      [{ apn: 'a"b' }, /character that can't be used/],
      [{}, /Say which settings/],
      [null, /Say which settings/],
    ]) refused(await change(device, values), reason);
    assert.equal((await change(device, { apn: "x" }, VISITOR)).status, 403);
    refused(await change({ identity: "nobody" }, { apn: "x" }), /no such device/);
    const older = await onlineDevice({ profile: (await newProfile()).id });
    refused(await change(older, { apn: "x" }), /settings inside its firmware/);
    const before = await secretKey("too short");
    try {
      refused(await change(device, { apn: "x" }), /ENV_SECRET_KEY/);
    } finally {
      await secretKey(before);
    }
    assert.equal((await orderOf(device)).sent, undefined);
  });
});
