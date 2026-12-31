// What one device is flashed with instead of the values of its profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withoutPasswords } from "../src/services/build-values.ts";
import { ROLE, call, createDevice, make, secretKey, session, sql, takeCalls } from "./support/api.mjs";

const { VISITOR, MANAGER, ADMIN } = ROLE;
const SCRIPT = ["ssid", "pass", "pin", "port", "ap", "list"].map((name) => `${name}={config.${name}}`).join("\n");
const SCHEMA = { ssid: "string", pass: "password", pin: "password", port: "number", ap: "boolean", list: "array" };
const DEFAULTS = { ssid: "Office", pass: "office-pass", pin: "", port: 8883, ap: false, list: ["a"] };

const newProfile = async (values = {}) => {
  const repository = await make("repositories", { name: "r", url: "u", branch: "main", containerName: "c", buildPath: "b", sshKey: "k", meta: {} });
  return make("deviceprofiles", { name: "p", script: SCRIPT, configSchema: SCHEMA, defConfigSchema: DEFAULTS, repository: repository.id, ...values });
};
const setUp = async (values) => {
  const profile = await newProfile(values);
  const device = await createDevice({ profile: profile.id });
  const path = `buildsettings/device/${device.id}`;
  const keep = (settings, as = MANAGER) => call("PUT", path, { as, body: { values: settings } });
  const own = async (as = MANAGER) => (await call("GET", path, { as })).json;
  const build = async (config = {}) => {
    await takeCalls();
    const res = await call("POST", "devices/local-flash", { as: MANAGER, body: { device: device.id, config } });
    const calls = await takeCalls();
    const script = calls.find((c) => c.what === "built")?.detail.script;
    return { res, passwords: calls.find((c) => c.what === "passwords")?.detail, ...(script && Object.fromEntries(script.split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)))) };
  };
  return { profile, device, keep, own, build };
};
const refused = async (answer, reason) => {
  const res = await answer;
  assert.deepEqual([res.status, reason.test(res.json?.message)], [400, true], res.text);
};

test("a device is flashed with its own values, until somebody goes back to the profile", async () => {
  const { keep, own, build } = await setUp();
  assert.deepEqual(await own(), { keeps: true, settings: [] });
  assert.equal((await build()).ssid, "Office");

  const kept = await keep({ ssid: "River House", pass: "sea view's 1", port: 1883, ap: true });
  assert.equal(kept.status, 200, kept.text);
  const first = await build();
  assert.deepEqual([first.ssid, first.pass, first.port, first.ap, first.pin], ["River\\ House", "sea\\ view\\'s\\ 1", "1883", "true", ""]);
  assert.equal((await build()).ssid, "River\\ House", "and the next time");

  // What was typed for one build counts more, also when it is what the profile says.
  const once = await build({ ssid: "Phone", pass: "office-pass" });
  assert.deepEqual([once.ssid, once.pass, once.port], ["Phone", "office-pass", "1883"]);
  assert.equal((await build()).ssid, "River\\ House");

  assert.deepEqual((await keep({ ssid: null })).json.settings.map((s) => s.key), ["ap", "pass", "port"]);
  const after = await build();
  assert.deepEqual([after.ssid, after.port], ["Office", "1883"]);
});

test("only what differs from the profile is kept, and a new value replaces the old one", async () => {
  const { profile, device, keep, own, build } = await setUp();
  await keep({ ssid: "One", port: 8883, pin: "" });
  assert.deepEqual((await own()).settings.map((s) => [s.key, s.value]), [["ssid", "One"]]);
  const before = (await own()).settings[0].at;
  await keep({ ssid: "Two" });
  const [now] = (await own()).settings;
  assert.equal(now.value, "Two");
  assert.ok(new Date(now.at) > new Date(before), "it says when it was changed last");
  assert.ok(now.by, "and by whom");
  await keep({ ssid: "Office" });
  assert.deepEqual((await own()).settings, []);

  // An empty one is a value too, such as no PIN where the others have one.
  await call("PUT", `deviceprofiles/${profile.id}`, { as: ADMIN, body: { defConfigSchema: { ...DEFAULTS, pin: "1234" } } });
  assert.equal((await build()).pin, "1234");
  await keep({ pin: "" });
  assert.equal((await build()).pin, "");
  assert.equal((await sql("select count(*)::int as n from device_build_setting where device = $1", [device.id]))[0].n, 1);
});

test("a password is used, and nobody reads it again", async () => {
  const { profile, device, keep, own, build } = await setUp();
  const answer = await keep({ pass: "S3aside-secret", ssid: "Villa" });
  const made = await build();
  assert.equal(made.pass, "S3aside-secret");
  assert.deepEqual(made.passwords, ["S3aside-secret"], "the log is told what to hide");
  const texts = [answer.text, made.res.text];
  for (const path of [`buildsettings/device/${device.id}`, `buildsettings/profile/${profile.id}`, `devices/${device.id}`, "devices", `devices/details/${device.identity}`, "deviceprofiles", "devicesconfig"])
    texts.push((await call("GET", path, { as: ADMIN })).text);
  for (const text of texts) assert.doesNotMatch(text, /S3aside/);
  const [pass, ssid] = (await own()).settings;
  assert.deepEqual([pass.key, pass.secret, "value" in pass], ["pass", true, false]);
  assert.deepEqual([ssid.value, "secret" in ssid], ["Villa", false]);
  const [{ all }] = await sql("select json_agg(s)::text as all from device_build_setting s where device = $1", [device.id]);
  assert.doesNotMatch(all, /S3aside|Villa/, "the database has neither in plain text");

  // Somebody who may change profiles could otherwise turn it into a text and read it.
  await call("PUT", `deviceprofiles/${profile.id}`, { as: ADMIN, body: { configSchema: { ...SCHEMA, pass: "string" } } });
  assert.equal("value" in (await own()).settings[0], false);
  assert.equal((await build()).pass, "S3aside-secret");
});

test("only managers see or change them", async () => {
  const { device, profile, keep } = await setUp();
  assert.equal((await keep({ ssid: "x" }, VISITOR)).status, 403);
  assert.equal((await call("GET", `buildsettings/device/${device.id}`, { as: VISITOR })).status, 403);
  assert.equal((await call("GET", `buildsettings/profile/${profile.id}`, { as: VISITOR })).status, 403);
  assert.equal((await call("GET", `buildsettings/device/${device.id}`)).status, 401);
  assert.equal((await call("GET", "buildsettings", { as: ADMIN })).status, 403, "there is no list of them");
});

test("what can't be built isn't kept", async () => {
  const { keep, own } = await setUp();
  await refused(keep({ pass: 'a"b' }), /pass has a character that can't be used/);
  await refused(keep({ ssid: "$(reboot)" }), /ssid has a character/);
  await refused(keep({ port: "ssl" }), /port needs to be a number/);
  await refused(keep({ ap: "yes" }), /ap needs to be on or off/);
  await refused(keep({ ssid: true }), /ssid needs to be a text or a number/);
  await refused(keep({ ssid: { a: 1 } }), /ssid needs to be a text or a number/);
  await refused(keep({ list: ["b"] }), /list is changed in the profile/);
  await refused(keep({ other: "x" }), /other is not a setting of this profile/);
  await refused(keep({ constructor: "x" }), /constructor is not a setting/);
  await refused(keep({ ssid: "x".repeat(1001) }), /ssid is too long/);
  await refused(keep(["x"]), /Say which settings/);
  await refused(keep(undefined), /Say which settings/);
  // One that is wrong keeps the others out as well.
  await refused(keep({ ssid: "Good", port: "bad" }), /port/);
  assert.deepEqual((await own()).settings, []);
  await refused(call("PUT", `buildsettings/device/${randomUUID()}`, { as: MANAGER, body: { values: {} } }), /no such device/);
  await refused(call("GET", "buildsettings/device/nonsense", { as: MANAGER }), /no such device/);
});

test("two people at the same moment don't get in each other's way", async () => {
  const { keep, own } = await setUp();
  const answers = await Promise.all(["A", "B", "C", "D"].map((ssid) => keep({ ssid, port: 1 })));
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200]);
  assert.equal((await own()).settings.length, 2);
});

test("with another profile, only what that one asks for counts", async () => {
  const { device, keep, own, build } = await setUp();
  await keep({ ssid: "Villa", port: 1883 });
  const other = await newProfile({ script: "ssid={config.ssid}", configSchema: { ssid: "string" }, defConfigSchema: { ssid: "Else" } });
  await call("PUT", `devices/${device.id}`, { as: MANAGER, body: { profile: other.id } });
  assert.deepEqual((await own()).settings.map((s) => s.key), ["ssid"]);
  assert.equal((await build()).ssid, "Villa");
});

test("a profile says how many devices have their own value", async () => {
  const { profile, keep } = await setUp();
  const second = await createDevice({ profile: profile.id });
  await keep({ ssid: "A", port: 1 });
  await call("PUT", `buildsettings/device/${second.id}`, { as: MANAGER, body: { values: { ssid: "B" } } });
  const counts = async () => (await call("GET", `buildsettings/profile/${profile.id}`, { as: MANAGER })).json;
  assert.deepEqual(await counts(), { ssid: 2, port: 1 });
  assert.equal((await call("DELETE", `devices/${second.id}`, { as: ADMIN })).status, 200);
  assert.deepEqual(await counts(), { ssid: 1, port: 1 }, "they go away with the device");
  assert.deepEqual(await sql("select id from device_build_setting where device = $1", [second.id]), []);
});

test("a value that can't be read any more never ends up in firmware", async () => {
  const { device, keep, own, build } = await setUp();
  await keep({ ssid: "Villa", port: 1883 });
  const before = await secretKey("z".repeat(32));
  try {
    assert.deepEqual((await own()).settings.map((s) => [s.key, s.unreadable, "value" in s]), [["port", true, false], ["ssid", true, false]]);
    await refused(build().then(({ res }) => res), /port kept for this device can't be read any more/);
    assert.equal((await build({ ssid: "New", port: 1 })).ssid, "New", "typing it again helps");
    await secretKey(null);
    assert.equal((await own()).keeps, false);
    await refused(keep({ ssid: "Two" }), /ENV_SECRET_KEY of this Hyphen needs exactly 32 characters/);
    assert.equal((await keep({ port: null })).status, 200, "going back needs no key");
    assert.equal((await build({ ssid: "New" })).port, "8883");
  } finally {
    await secretKey(before);
  }
  // Somebody who can write in the database can't move one to another setting.
  await sql("update device_build_setting set key = 'pass' where device = $1", [device.id]);
  assert.deepEqual((await own()).settings.map((s) => [s.key, s.unreadable]), [["pass", true]]);
});

test("passwords stay out of the log of a build, also when one comes in two parts", () => {
  const said = [];
  const log = withoutPasswords(["sea view", "sea view 22", "1234", "abc", ""], (text) => said.push(text));
  log.add("Compiling main.cpp\nerror: \"sea");
  assert.deepEqual(said, ["Compiling main.cpp\n"]);
  log.add(" view 22\" and sea\\ view\npin 1234, abc\nlast 12");
  log.add("34");
  log.end();
  log.end();
  assert.deepEqual(said.slice(1), ['error: "•••" and •••\npin •••, abc\n', "last •••"]);
});
