import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, onlineDevice, sql, takeCalls, until } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const [CONFIRMED, REFUSED, WAITING, CANCELLED, NO_ANSWER] = [1, -1, 0, 2, 3];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** After a message, a command that waits leaves within this time. */
const SOON = 5800;

const command = async ({ identity }, actionName, data = "", more = {}) => {
  const res = await call("POST", "devicesconfig", { as: MANAGER, body: { identity, actionName, actionType: "Function", data, ...more } });
  assert.equal(res.status, 200, res.text);
  return res.json;
};
const now = async ({ id }) => (await call("GET", "devicesconfig", { as: MANAGER, query: { where: { id } } })).json[0];
const reaches = (row, state) => until(`state ${state} of ${row.actionName}`, async () => ((await now(row)).state === state ? now(row) : null));
const answer = (device, row, value) =>
  deviceMessage(`Hy/Post/${row.actionType}/Result/${device.identity}/${row.actionName}/${row.id}`, JSON.stringify({ value, key: row.actionName, id: device.identity, request: row.id }));
const speaks = (device) => deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, payload: { a: 1 } }));
// The list of what was sent is shared, so each test looks for its own device.
const everything = [];
const sent = async ({ identity }, name) => {
  everything.push(...(await takeCalls()));
  return everything.filter((c) => c.what === "published" && c.detail.topic.includes(`/${identity}/${name}/`)).map((c) => c.detail);
};
const describeFunction = (name, values = {}) => make("commanddescriptions", { type: "Function", name, ...values }, USER_MANAGER);
const unique = (name) => `${name}_${randomUUID().slice(0, 8)}`;

describe("commands to devices", { concurrency: 12 }, () => {
  test("a command without an answer goes out once, and says that nobody knows", async () => {
    const device = await onlineDevice();
    const row = await command(device, "restart", "1");
    assert.equal(row.state, WAITING);
    assert.equal(row.sentCount, 1);
    assert.ok(Date.parse(row.meta.answerBy) > Date.now() - 1000);
    assert.deepEqual(await sent(device, "restart"), [{ topic: `Hy/Post/Function/${device.identity}/restart/${row.id}`, message: "1" }]);
    await reaches(row, NO_ANSWER);
    for (let i = 0; i < 3; i++) await speaks(device);
    await wait(SOON);
    assert.equal((await sent(device, "restart")).length, 1, "never again by itself");
    // The answer was only late.
    await answer(device, row, 1);
    assert.equal((await reaches(row, CONFIRMED)).value, "1");
  });

  test("what an answer means comes from the description of the function", async () => {
    const [interval, zone] = [unique("interval"), unique("zone")];
    await describeFunction(interval, { input: { kind: "number", min: 1, max: 15, whole: true }, refusals: [{ answer: "0", reason: "It takes 1 to 15 minutes" }] });
    await describeFunction(zone, { input: { kind: "number", min: -12, max: 12, whole: true }, refusals: [{ answer: "-1" }] });
    const device = await onlineDevice();
    for (const [name, data, value, state, reason] of [
      [interval, "99", 0, REFUSED, "It takes 1 to 15 minutes"],
      [interval, "0", 0, REFUSED, "It takes 1 to 15 minutes"],
      [interval, "5", 5, CONFIRMED],
      [zone, "5", -1, REFUSED],
      [zone, "13", "-1", REFUSED],
      [zone, "-1", -1, CONFIRMED], // the zone is really -1
    ]) {
      const row = await command(device, name, data);
      await answer(device, row, value);
      const after = await reaches(row, state);
      assert.equal(after.value, String(value));
      assert.equal(after.meta.described, true);
      assert.equal(after.meta.reason, reason, `${name} ${data}`);
    }
  });

  test("an answer of a function that nobody described is passed on without a guess", async () => {
    const device = await onlineDevice();
    const row = await command(device, unique("mystery"), "1");
    await answer(device, row, 0);
    const after = await reaches(row, CONFIRMED);
    assert.equal(after.value, "0");
    assert.ok(!after.meta.described);
  });

  test("a command for an offline device waits, and goes out once after its next message", async () => {
    const device = await createDevice();
    const row = await command(device, "restart");
    assert.deepEqual([row.state, row.sentCount, row.sentAt], [WAITING, 0, null]);
    assert.equal((await sent(device, "restart")).length, 0);
    // The server hears its own orders back from the broker. That isn't the device.
    await deviceMessage(`Hy/Post/Function/${device.identity}/other/${randomUUID()}`, "1");
    await deviceMessage(`Hy/Config/${device.identity}/Time`, JSON.stringify({ time: "now" }));
    await until("the messages are stored", async () => (await sql("select count(*)::int as n from device_streams where device = $1", [device.identity]))[0].n === 2);
    assert.equal((await sql("select last_touched from device where id = $1", [device.id]))[0].last_touched, null, "it isn't online");
    await wait(SOON);
    assert.equal((await sent(device, "restart")).length, 0);

    for (let i = 0; i < 4; i++) await speaks(device);
    await wait(SOON);
    assert.equal((await sent(device, "restart")).length, 1);
    await reaches(row, NO_ANSWER);
  });

  test("a command can wait for the next message of a device that is asleep most of the time", async () => {
    const device = await onlineDevice();
    const row = await command(device, "restart", "", { wait: true });
    assert.equal(row.sentCount, 0);
    await speaks(device);
    await wait(SOON);
    assert.equal((await sent(device, "restart")).length, 1);
  });

  test("a function that is safe to repeat goes out again after the next message, until it answers", async () => {
    const name = unique("interval");
    await describeFunction(name, { repeat: true });
    const device = await onlineDevice();
    const row = await command(device, name, "5");
    await wait(1300);
    const waiting = await now(row);
    assert.equal(waiting.state, WAITING);
    assert.equal(waiting.meta.repeat, true);
    assert.ok(Math.abs(Date.parse(waiting.meta.until) - Date.now() - 24 * 3600_000) < 60_000);
    await speaks(device);
    await wait(SOON);
    assert.equal((await sent(device, name)).length, 2);
    await answer(device, row, 5);
    await reaches(row, CONFIRMED);
    await speaks(device);
    await wait(SOON);
    assert.equal((await sent(device, name)).length, 2);
  });

  test("repeating stops after a day", async () => {
    const name = unique("interval");
    await describeFunction(name, { repeat: true });
    const device = await onlineDevice();
    const row = await command(device, name, "5");
    await wait(1300);
    await sql(`update device_config set meta = meta || '{"until": "2026-01-01T00:00:00.000Z"}' where id = $1`, [row.id]);
    await speaks(device);
    await reaches(row, NO_ANSWER);
    await wait(SOON);
    assert.equal((await sent(device, name)).length, 1);
  });

  test("the newest value of a repeated function counts, not an older one that comes back", async () => {
    const name = unique("interval");
    await describeFunction(name, { repeat: true });
    const device = await createDevice();
    const [first, second] = [await command(device, name, "5"), await command(device, name, "10")];
    assert.equal((await now(first)).state, CANCELLED);
    await speaks(device);
    await wait(SOON);
    assert.deepEqual((await sent(device, name)).map((m) => m.message), ["10"]);
    assert.equal((await now(second)).sentCount, 1);
  });

  test("commands that wait go out in the order they were given", async () => {
    const device = await createDevice();
    for (const value of ["a", "b", "c", "d"]) await command(device, "append", value);
    await speaks(device);
    await wait(SOON);
    assert.deepEqual((await sent(device, "append")).map((m) => m.message), ["a", "b", "c", "d"]);
  });

  test("a cancelled command never leaves, and one that already left can't be taken back", async () => {
    const [asleep, awake] = [await createDevice(), await onlineDevice()];
    const cancel = (row) => call("PUT", "devicesconfig", { as: MANAGER, body: { query: { id: row.id }, update: { state: 1, value: "made up" } } });
    const held = await command(asleep, "restart");
    assert.equal((await cancel(held)).status, 200);
    const after = await now(held);
    assert.deepEqual([after.state, after.value], [CANCELLED, null]);
    await speaks(asleep);
    await wait(SOON);
    assert.equal((await sent(asleep, "restart")).length, 0);

    const gone = await command(awake, "restart");
    await cancel(gone);
    await answer(awake, gone, 1);
    await reaches(gone, CONFIRMED);
  });

  test("only the device itself answers, and only what it was sent", async () => {
    const [mine, other, asleep] = [await onlineDevice(), await onlineDevice(), await createDevice()];
    const row = await command(mine, "restart");
    await answer(other, row, 1);
    const held = await command(asleep, "restart");
    await sql("update device_config set state = 0 where id = $1", [held.id]);
    await deviceMessage(`Hy/Post/Function/Result/${mine.identity}/restart/${held.id}`, JSON.stringify({ value: 1, id: mine.identity, request: held.id }));
    await wait(500);
    assert.equal((await now(row)).value, null);
    assert.equal((await now(held)).value, null);
  });

  test("nobody can store a command with an answer of their own", async () => {
    const device = await onlineDevice();
    const row = await command(device, "restart", "1", { state: 1, value: "7", sentCount: 9, meta: { described: true }, topic: "$aws/x", id: randomUUID() });
    assert.deepEqual([row.state, row.value ?? null, row.sentCount], [WAITING, null, 1]);
    assert.equal(row.topic, `Hy/Post/Function/${device.identity}/restart`);
    assert.ok(!row.meta.described);
  });

  test("a hidden value reaches the device, and stays nowhere else", async () => {
    const name = unique("password");
    await describeFunction(name, { input: { kind: "text", secret: true } });
    const device = await onlineDevice();
    const row = await command(device, name, "network|top-secret");
    assert.ok(!JSON.stringify(row).includes("top-secret"));
    const [order] = await sent(device, name);
    assert.equal(order.message, "network|top-secret");
    assert.ok(!(await call("GET", "devicesconfig", { as: ADMIN, query: { where: { identity: device.identity } } })).text.includes("top-secret"));
    const passedOn = await deviceMessage(order.topic, order.message);
    assert.equal(passedOn.message, "[hidden]");
    await answer(device, row, 1);
    await reaches(row, CONFIRMED);
    const stored = await sql(
      `select (select string_agg(convert_from(payload, 'UTF8'), ' ') from device_streams where device = $1) as history, (select string_agg(coalesce(data, ''), ' ') from device_config where identity = $1) as commands`,
      [device.identity],
    );
    assert.ok(!JSON.stringify(stored).includes("top-secret"), JSON.stringify(stored));
  });

  test("a variable is read with whatever the device says", async () => {
    const device = await onlineDevice();
    const row = await command(device, "timezone", "", { actionType: "Variable" });
    await answer(device, row, -1);
    assert.equal((await reaches(row, CONFIRMED)).value, "-1");
  });

  test("a firmware order isn't sent after its key has run out", async () => {
    const device = await createDevice();
    const res = await call("POST", "devices/ota", { as: MANAGER, body: { deviceId: device.identity, buildId: randomUUID(), host: "https://example.test/api/v2/" } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.sentCount, 0);
    assert.ok(Date.parse(res.json.meta.until) - Date.now() < 15 * 60_000);
    await sql(`update device_config set meta = meta || '{"until": "2026-01-01T00:00:00.000Z"}' where id = $1`, [res.json.id]);
    await speaks(device);
    await reaches(res.json, NO_ANSWER);
    await wait(SOON);
    assert.equal((await sent(device, "otaUpdate")).length, 0);
  });
});

test("descriptions belong to every device or to one profile, and the closest one counts", async () => {
  const profile = await make("deviceprofiles", { name: "Other hardware", configSchema: {}, defConfigSchema: {} });
  const name = unique("level");
  await describeFunction(`${name}*`, { refusals: [{ answer: "0", reason: "any" }] });
  await describeFunction(`${name}_35`, { refusals: [{ answer: "1", reason: "this pin" }] });
  await describeFunction(`${name}*`, { profile: profile.id, refusals: [{ answer: "2", reason: "this profile" }] });
  const [plain, special] = [await onlineDevice(), await onlineDevice({ profile: profile.id })];
  for (const [device, called, value, state, reason] of [
    [plain, `${name}_33`, 0, REFUSED, "any"],
    [plain, `${name}_35`, 1, REFUSED, "this pin"],
    [plain, `${name}_35`, 0, CONFIRMED],
    [special, `${name}_35`, 2, REFUSED, "this profile"],
    [special, `${name}_35`, 1, CONFIRMED],
  ]) {
    const row = await command(device, called, "x");
    await answer(device, row, value);
    assert.equal((await reaches(row, state)).meta.reason, reason, `${called} ${value}`);
  }
  assert.equal((await call("DELETE", `deviceprofiles/${profile.id}`, { as: ADMIN })).status, 200);
  const left = (await call("GET", "commanddescriptions", { as: MANAGER, query: { where: { name: `${name}*` } } })).json;
  assert.equal(left.length, 1, "it goes with its profile");
});

test("a description is checked before it is saved", async () => {
  const add = (body, as = USER_MANAGER) => call("POST", "commanddescriptions", { as, body });
  const name = unique("checked");
  assert.equal((await add({ type: "Function", name }, MANAGER)).status, 403);
  assert.equal((await call("GET", "commanddescriptions", { as: VISITOR })).status, 403);
  for (const body of [
    { name },
    { type: "Other", name },
    { type: "Function" },
    { type: "Function", name: "a/b" },
    { type: "Function", name: "*" },
    { type: "Function", name: "a*b" },
    { type: "Function", name, profile: randomUUID() },
    { type: "Function", name, input: { kind: "number", min: 5, max: 1 } },
    { type: "Function", name, input: { kind: "number", min: "1" } },
    { type: "Function", name, input: { kind: "choice", choices: [] } },
    { type: "Function", name, input: { kind: "choice", choices: [{ value: "1", label: "a" }, { value: "1", label: "b" }] } },
    { type: "Function", name, input: { kind: "password" } },
    { type: "Function", name, input: { kind: "text", extra: 1 } },
    { type: "Function", name, refusals: [{ reason: "x" }] },
    { type: "Function", name, refusals: [{ answer: "0" }, { answer: "0" }] },
    { type: "Function", name, repeat: "yes" },
    { type: "Function", name, repeat: true, confirm: "It restarts" },
  ])
    assert.equal((await add(body)).status, 400, JSON.stringify(body));
  const made = await add({ type: "Function", name: ` ${name} `, description: "What it does", input: { kind: "number", min: 1 }, refusals: [{ answer: 0, reason: "no" }] });
  assert.equal(made.status, 200, made.text);
  assert.equal(made.json.name, name);
  assert.deepEqual(made.json.refusals, [{ answer: "0", reason: "no" }]);
  assert.equal((await add({ type: "Function", name })).status, 409);
  assert.equal((await add({ type: "Variable", name })).status, 200, "a variable can have the same name");
  assert.equal((await call("PUT", `commanddescriptions/${made.json.id}`, { as: USER_MANAGER, body: { description: "Better" } })).json.description, "Better");
});

test("HyphenOS comes described, as records that can be changed", async () => {
  const all = (await call("GET", "commanddescriptions", { as: MANAGER })).json;
  const find = (name) => all.find((d) => d.name === name && !d.profile);
  assert.deepEqual(find("setPublicationInterval").input, { kind: "number", min: 1, max: 15, whole: true, unit: "minutes" });
  assert.equal(find("setPublicationInterval").repeat, true);
  assert.equal(find("setWifi").input.secret, true);
  for (const name of ["reboot", "clearAllDevices", "restoreDefaults", "setSimPin", "addDevice", "removeDevice"]) assert.equal(find(name).repeat, false, name);
  assert.ok(find("reboot").confirm);
});
