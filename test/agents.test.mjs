// What an assistant such as Claude sees of the fleet, over MCP.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, onlineDevice, reading, sign, sql, until } from "./support/api.mjs";
import { agent, ask, refusal, use } from "./support/agents.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;
const siteOf = (name = "River") => make("sites", { name: named(name), timezone: "America/Bogota" });
const profileOf = (values = {}) => make("deviceprofiles", { name: named("Logger"), ...values });
const highlightOf = (sources, values = {}) => make("highlights", { name: named("Level"), unit: "m", decimals: 2, show: "line", sources, ...values });
const ago = (device, minutes) =>
  sql(`update device_streams set created_at = now() - $2::int * interval '1 minute' where id = (select id from device_streams where device = $1 order by created_at desc limit 1)`, [device.identity, minutes]);
/** Readings that came in so many minutes ago, the oldest first. */
const history = async (device, readings) => {
  for (const [minutes, payload] of readings) {
    await reading(device.identity, { payload });
    await ago(device, minutes);
  }
};
const TOOLS = ["fleet_overview", "find_devices", "get_device", "latest_values", "get_payloads", "list_orders", "read_variable"];

describe("agents", { concurrency: 8 }, () => {
  test("both versions of MCP find the same tools, and every one only reads", async () => {
    const hello = await ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, { before: true });
    assert.equal(hello.result?.serverInfo.name, "hyphen", hello.text);
    assert.equal(hello.result.protocolVersion, "2025-11-25");
    assert.match(hello.result.instructions, /never.*instructions/is);
    const found = await ask("server/discover");
    assert.ok(found.result?.supportedVersions.includes("2026-07-28"), found.text);

    const [now, before] = [await ask("tools/list"), await ask("tools/list", {}, { before: true })];
    for (const { result, text } of [now, before]) {
      assert.deepEqual(result?.tools.map(({ name }) => name), TOOLS, text);
      for (const { name, title, description, annotations, inputSchema } of result.tools) {
        assert.ok(title && description.length > 40, name);
        assert.deepEqual([annotations.readOnlyHint, annotations.openWorldHint], [true, false], name);
        assert.equal(inputSchema.additionalProperties, false, name);
      }
    }
    // What somebody may see is theirs, so nothing in between keeps it for others.
    assert.equal(now.result.cacheScope, "private");
  });

  test("only an agent gets in, for a person who is still a manager, and it opens nothing else", async () => {
    for (const role of [VISITOR, MANAGER, ADMIN]) {
      const uid = randomUUID();
      const person = sign({ uid, user: { uid, name: "x", role } });
      assert.equal((await ask("tools/list", {}, { as: person })).status, 403, `a person with role ${role}`);
    }
    assert.equal((await ask("tools/list", {}, { as: agent({}, { role: VISITOR }) })).status, 403);
    assert.equal((await ask("tools/list", {}, { as: agent({}, { role: USER_MANAGER }) })).status, 200);
    for (const odd of [{ id: "" }, { id: 5 }, { sites: "all" }, { sites: undefined }, { sites: ["not an id"] }])
      assert.equal((await ask("tools/list", {}, { as: agent(odd) })).status, 403, JSON.stringify(odd));
    const as = agent({}, { role: ADMIN });
    for (const [method, path, body] of [["GET", "devices"], ["GET", "sites"], ["POST", "devicesconfig", { identity: "x", actionName: "reboot" }]])
      assert.equal((await call(method, path, { as, body })).status, 403, path);
    assert.equal((await call("GET", "mcp", { as })).status, 404);
  });

  test("the overview has the sites, who is online, what is measured and what is wrong", async () => {
    const [river, farm] = [await siteOf(), await siteOf("Farm")];
    const { name } = await highlightOf([{ profile: (await profileOf()).id, key: "l" }]);
    const here = await onlineDevice({ name: named("Here"), site: river.id });
    const gone = await createDevice({ name: named("Gone"), site: river.id });
    await createDevice({ site: farm.id });
    await sql(`insert into device_problem (device, kind, sensor, detail, started_at, noticed_at, quiet, created_at, updated_at) values ($1, 'battery', '', '{"value":21,"below":30}', now() - interval '2 hours', now(), false, now(), now())`, [gone.id]);

    const mine = await use("fleet_overview", {}, { as: agent({ sites: [river.id] }) });
    assert.deepEqual(mine.devices, { total: 2, online: 1, offline: 1 });
    assert.deepEqual(mine.sites, [{ name: river.name, timezone: "America/Bogota", devices: 2, online: 1 }]);
    assert.ok(mine.highlights.some((one) => one.name === name && one.unit === "m"));
    const [problem, ...others] = mine.open_problems;
    assert.deepEqual([problem.device, problem.identity, problem.problem, problem.value, others.length], [gone.name, gone.identity, "battery", 21, 0]);
    assert.ok(Date.now() - Date.parse(problem.since) > 7_000_000);

    const all = await use("fleet_overview");
    assert.ok(all.devices.total >= 3 && all.sites.some((one) => one.name === farm.name));
    assert.ok(here.id);
  });

  test("devices are found by a part of their name, their site, their profile and whether they are online", async () => {
    const tag = randomUUID().slice(0, 8);
    const [site, profile] = [await siteOf(), await profileOf()];
    const one = await onlineDevice({ name: `100%_${tag} one`, site: site.id, profile: profile.id, lat: 1.5, lng: -75 });
    const two = await createDevice({ name: `1000 ${tag} two`, site: site.id });
    const names = async (args, options) => (await use("find_devices", args, options)).devices.map(({ identity }) => identity);
    assert.deepEqual(await names({ text: `100%_${tag}` }), [one.identity], "% and _ are no patterns");
    assert.deepEqual((await names({ text: tag.toUpperCase() })).sort(), [one.identity, two.identity].sort());
    assert.deepEqual(await names({ text: two.identity.slice(0, 20) }), [two.identity]);
    assert.deepEqual(await names({ site: site.name.toUpperCase(), online: true }), [one.identity]);
    assert.deepEqual(await names({ site: site.id, online: false }), [two.identity]);
    assert.deepEqual(await names({ profile: profile.name }), [one.identity]);
    assert.deepEqual(await names({ text: tag }, { as: agent({ sites: [(await siteOf()).id] }) }), []);
    const [found] = (await use("find_devices", { text: `100%_${tag}` })).devices;
    assert.deepEqual({ ...found, last_heard: undefined }, { name: one.name, identity: one.identity, site: site.name, profile: profile.name, online: true, last_heard: undefined, lat: 1.5, lng: -75 });
    assert.match(await refusal("find_devices", { site: "Nowhere" }), /no site.*fleet_overview/i);
  });

  test("a long list comes in parts, and no part is too long", async () => {
    const tag = randomUUID().slice(0, 8);
    const site = await siteOf("A site with quite a long name for a place on a river");
    await Promise.all(Array.from({ length: 60 }, (_, i) => createDevice({ name: `${tag} a station with a long name, number ${i}`, site: site.id })));
    const seen = new Set();
    let start = 0;
    let parts = 0;
    while (start !== undefined) {
      const part = await use("find_devices", { text: tag, start });
      assert.equal(part.total, 60);
      for (const { identity } of part.devices) assert.ok(!seen.has(identity) && seen.add(identity));
      start = part.next_start;
      assert.ok(++parts < 20);
    }
    assert.equal(seen.size, 60);
    assert.ok(parts > 1);
  });

  test("one device has its sensors, what it can do and what is wrong", async () => {
    const site = await siteOf();
    const sensor = await make("sensors", { name: "Snow pillow", identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "digital", pins: [] });
    const device = await onlineDevice({ name: named("Pass"), site: site.id, notes: "Behind the hut" });
    await make("devices/sensor", { deviceId: device.id, sensorId: sensor.id }).catch(() => {});
    await sql(`delete from device_sensor where device = $1`, [device.id]);
    await sql(`insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.id, sensor.id, `${sensor.identity}:0`]);
    await make("commanddescriptions", { type: "Function", name: `gate_${device.identity}`, description: "Opens the gate", input: { kind: "choice", choices: [{ value: "1", label: "Open" }] } });
    await sql(`insert into device_registration (identity, functions, variables, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.identity, JSON.stringify([`gate_${device.identity}`, "reboot", "otaUpdate", "mystery"]), JSON.stringify(["timezone"])]);

    const found = await use("get_device", { device: device.identity });
    assert.deepEqual([found.name, found.identity, found.site, found.timezone, found.online, found.notes], [device.name, device.identity, site.name, "America/Bogota", true, "Behind the hut"]);
    assert.deepEqual(found.sensors, [{ key: `${sensor.identity}:0`, name: "Snow pillow" }]);
    assert.deepEqual(found.functions.map(({ name }) => name), [`gate_${device.identity}`, "reboot", "mystery"], "another page of Hyphen takes care of updates");
    assert.deepEqual(found.functions[0], { name: `gate_${device.identity}`, description: "Opens the gate", agents: "needs approval", input: { kind: "choice", choices: [{ value: "1", label: "Open" }] } });
    assert.deepEqual(found.functions[2], { name: "mystery", agents: "needs approval" });
    assert.equal(found.variables[0].name, "timezone");
    assert.deepEqual(found.open_problems, []);

    for (const by of [device.id, device.name.toUpperCase()]) assert.equal((await use("get_device", { device: by })).identity, device.identity);
    await createDevice({ name: device.name });
    assert.match(await refusal("get_device", { device: device.name }), /2 devices.*identity/i);
    const elsewhere = { as: agent({ sites: [(await siteOf()).id] }) };
    const unknown = await refusal("get_device", { device: "nothing" }, elsewhere);
    // It doesn't say that there is one somewhere else.
    assert.equal((await refusal("get_device", { device: device.identity }, elsewhere)).replace(device.identity, "nothing"), unknown);
  });

  test("a value has the meaning people gave it, with its unit and its age", async () => {
    const site = await siteOf();
    const [four, three] = [await profileOf(), await profileOf()];
    const level = await highlightOf([{ profile: four.id, key: "l" }, { profile: three.id, key: "mm", scale: 0.001, offset: 0.1, noReading: [-9999] }]);
    const rain = await highlightOf([{ profile: four.id, key: "pre" }], { name: named("Rain"), unit: "mm" });
    const [a, b, silent, never] = await Promise.all([[four, "a"], [three, "b"], [three, "c"], [four, "d"]].map(([profile, name]) => createDevice({ name: `${name} ${randomUUID().slice(0, 6)}`, site: site.id, profile: profile.id })));
    await history(a, [[90, { l: 2, pre: 1 }], [20, { l: 2.5 }]]);
    await history(b, [[5, { mm: 1300 }]]);
    await history(silent, [[5, { mm: -9999 }]]);

    const asked = { site: site.name, highlight: level.name.toLowerCase() };
    const { total, devices } = await use("latest_values", asked);
    assert.equal(total, 4);
    const [one, two, three_, four_] = devices;
    assert.deepEqual([one.device, one.identity, one.minutes_ago, one.values], [a.name, a.identity, 20, [{ name: level.name, value: 2.5, unit: "m" }]]);
    assert.deepEqual([two.minutes_ago, two.values], [5, [{ name: level.name, value: 1.4, unit: "m" }]], "without the noise of a computer's sums");
    assert.deepEqual(three_.values, [{ name: level.name, value: null, unit: "m", note: "the sensor gave no reading" }]);
    assert.deepEqual([four_.identity, four_.values, four_.note], [never.identity, [], "no readings yet"]);

    // Some devices send every value in a message of its own.
    const [whole] = (await use("latest_values", { device: a.identity })).devices;
    assert.deepEqual(whole.values, [{ name: level.name, value: 2.5, unit: "m" }, { name: rain.name, value: 1, unit: "mm", minutes_ago: 90 }]);

    await deviceMessage(`Hy/Post/Maintain/${b.identity}`, JSON.stringify({ device: b.identity, payload: { mm: 100 } }));
    const repaired = await until("the repair is stored", async () => (await use("latest_values", { device: b.identity })).devices.find(({ note }) => note));
    assert.match(repaired.note, /maintenance/);
    assert.match(await refusal("latest_values", { highlight: "Happiness" }), /no highlight.*fleet_overview/i);
  });

  test("where did it rain in the last hour", async () => {
    const [site, profile] = [await siteOf(), await profileOf()];
    const rain = await highlightOf([{ profile: profile.id, key: "pre", noReading: [-9999] }], { name: named("Rain"), unit: "mm" });
    const [wet, dry] = [await createDevice({ name: "a wet", site: site.id, profile: profile.id }), await createDevice({ name: "b dry", site: site.id, profile: profile.id })];
    await history(wet, [[100, { pre: 50 }], [50, { pre: 4.1 }], [35, { pre: -9999 }], [20, { pre: 0.2 }], [5, { pre: 0 }]]);
    await history(dry, [[5, { pre: 0 }]]);
    const { devices } = await use("latest_values", { site: site.id, highlight: rain.name, over_minutes: 60 });
    assert.deepEqual(devices.map(({ device, values }) => [device, values[0].value, values[0].over]), [
      ["a wet", 0, { readings: 3, lowest: 0, highest: 4.1, average: 1.43333, sum: 4.3 }],
      ["b dry", 0, { readings: 1, lowest: 0, highest: 0, average: 0, sum: 0 }],
    ]);
    assert.match(await refusal("latest_values", { over_minutes: 100_000 }), /over_minutes/);
  });

  test("payloads come newest first, page by page, without what is about commands", async () => {
    const device = await createDevice();
    await history(device, Array.from({ length: 12 }, (_, i) => [60 - i, { n: i }]));
    await deviceMessage(`Hy/Post/Heartbeat/${device.identity}`, JSON.stringify({ device: device.identity, pow: { bat: 80 } }));
    await deviceMessage(`Hy/Post/Function/Result/${device.identity}/setWifi/${randomUUID()}`, JSON.stringify({ id: device.identity, value: "home|hunter2" }));
    const first = await use("get_payloads", { device: device.identity });
    assert.deepEqual(first.payloads.map(({ content }) => content.payload.n), [11, 10, 9, 8, 7]);
    assert.equal(first.payloads[0].topic, `Hy/Post/Reading/${device.identity}`);
    const second = await use("get_payloads", { device: device.identity, before: first.next_before, limit: 20 });
    assert.deepEqual(second.payloads.map(({ content }) => content.payload.n), [6, 5, 4, 3, 2, 1, 0]);
    assert.equal(second.next_before, undefined);
    const beats = await use("get_payloads", { device: device.identity, kind: "heartbeats" });
    assert.deepEqual(beats.payloads.map(({ content }) => content.pow), [{ bat: 80 }]);
    assert.ok(!(await ask("tools/call", { name: "get_payloads", arguments: { device: device.identity, limit: 20 } })).text.includes("hunter2"));
    assert.match(await refusal("get_payloads", { device: device.identity, before: "yesterday" }), /before/);
  });

  test("a payload that is too long is cut, and the rest still comes", async () => {
    const device = await createDevice();
    await history(device, [[3, { small: 1 }], [2, { text: "ü".repeat(9000) }], [1, { text: "x".repeat(5000) }]]);
    const seen = [];
    let before;
    do {
      const { payloads, next_before } = await use("get_payloads", { device: device.identity, limit: 3, ...(before && { before }) });
      seen.push(...payloads);
      before = next_before;
    } while (before && seen.length < 10);
    assert.deepEqual(seen.map(({ cut, content }) => [cut, typeof content]), [[undefined, "object"], [true, "string"], [undefined, "object"]]);
    assert.ok(seen[1].content.includes("üüü") && seen[2].content.payload.small === 1);
  });

  test("orders say what was sent and what came of it, never a secret", async () => {
    const [site, uid] = [await siteOf(), randomUUID()];
    const device = await createDevice({ name: named("Pump"), site: site.id });
    const person = sign({ uid, user: { uid, name: "Ana", role: MANAGER } });
    const order = (as, actionName, data, actionType = "Function") => call("POST", "devicesconfig", { as, body: { identity: device.identity, actionName, actionType, data } }).then(({ json }) => json);
    const mine = await order(person, "setPublicationInterval", "99");
    await order(MANAGER, "setWifi", "home|hunter2");
    await order(MANAGER, "timezone", "", "Variable");
    await sql(`update device_config set state = -1, sent_at = now(), sent_count = 1, value = '0', meta = meta || '{"reason":"It takes whole minutes from 1 to 15","described":true}' where id = $1`, [mine.id]);
    // From before Hyphen knew which ones are secret.
    await sql(`insert into device_config (identity, action_name, action_type, data, state, created_at, updated_at) values ($1, 'setSimPin', 'Function', '1234', 1, now() - interval '1 day', now())`, [device.identity]);

    const as = agent({}, { uid });
    const answer = await ask("tools/call", { name: "list_orders", arguments: { device: device.identity } }, { as });
    assert.ok(!/hunter2|1234/.test(answer.text), answer.text);
    const { orders, total } = JSON.parse(answer.result.content[0].text);
    assert.equal(total, 4);
    const [zone, wifi, interval, pin] = orders;
    assert.deepEqual([zone.kind, zone.name, zone.state], ["variable", "timezone", "waiting for the device"]);
    assert.deepEqual([wifi.sent, wifi.by], ["[hidden]", "someone else"]);
    assert.deepEqual([interval.device, interval.identity, interval.kind, interval.name, interval.sent, interval.state, interval.answer, interval.reason, interval.by], [device.name, device.identity, "function", "setPublicationInterval", "99", "refused by the device", "0", "It takes whole minutes from 1 to 15", "Ana"]);
    assert.equal(pin.sent, "[hidden]");
    assert.equal((await use("list_orders", {}, { as: agent({ sites: [site.id] }) })).total, 4);
    assert.equal((await use("list_orders", {}, { as: agent({ sites: [(await siteOf()).id] }) })).total, 0);
  });

  test("a connection can look 60 times a minute, and another one isn't slowed down by it", async () => {
    // Not in the last seconds of a minute, because then it starts again.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 8000) await new Promise((resolve) => setTimeout(resolve, left + 50));
    const [busy, other] = [{ as: agent() }, { as: agent() }];
    for (let i = 0; i < 5; i++) await ask("tools/list", {}, busy);
    const all = await Promise.all(Array.from({ length: 63 }, () => ask("tools/call", { name: "find_devices", arguments: { text: "nothing" } }, busy)));
    const over = all.filter(({ result }) => result?.isError);
    assert.equal(over.length, 3);
    assert.match(over[0].result.content[0].text, /60 look-ups a minute.*again in \d+ second/i);
    await use("find_devices", { text: "nothing" }, other);
  });

  test("a mistake is explained, so that the assistant can correct it", async () => {
    for (const [name, args, said] of [
      ["find_devices", { sight: "River" }, /sight|additional/i],
      ["find_devices", { start: -1 }, /start/],
      ["get_device", {}, /device/],
      ["get_payloads", { device: "x", limit: 500 }, /limit/],
      ["get_payloads", { device: "'; drop table device; --" }, /no device.*find_devices/i],
    ])
      assert.match(await refusal(name, args), said, `${name} ${JSON.stringify(args)}`);
    const unknown = await ask("tools/call", { name: "erase_everything", arguments: {} });
    assert.ok(unknown.error || unknown.result?.isError, unknown.text);
  });
});
