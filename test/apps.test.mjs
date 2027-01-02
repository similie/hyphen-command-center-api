// What a program with a key can read. Others build on these names and shapes, so they only ever get more.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, make, onlineDevice, reading, routes, sign, sql, until } from "./support/api.mjs";
import { agent, ask } from "./support/agents.mjs";
import { all, app, get, read } from "./support/apps.mjs";

const { MANAGER, ADMIN } = ROLE;
const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;
const siteOf = (name = "River") => make("sites", { name: named(name), timezone: "America/Bogota" });
const profileOf = (values = {}) => make("deviceprofiles", { name: named("Logger"), ...values });
const highlightOf = (sources, values = {}) => make("highlights", { name: named("Level"), unit: "m", decimals: 2, show: "line", sources, ...values });
const problem = (device, { kind = "battery", hours = 2, ended = false, detail = { value: 21, below: 30, together: true } } = {}) =>
  sql(`insert into device_problem (device, kind, sensor, detail, started_at, noticed_at, ended_at, quiet, created_at, updated_at) values ($1, $2, $3, $4, now() - $5::int * interval '1 hour', now(), ${ended ? "now()" : "null"}, false, now(), now())`, [device.id, kind, randomUUID(), JSON.stringify(detail), hours]);
const refused = async (status, words, path, query, as) => {
  const { status: said, json, text } = await get(path, query, as);
  assert.equal(said, status, `${path} ${JSON.stringify(query)}: ${text}`);
  assert.match(json.message, words);
};

describe("apps", { concurrency: 8 }, () => {
  test("only an app gets in, and it opens nothing else", async () => {
    const uid = randomUUID();
    const person = sign({ uid, user: { uid, name: "x", role: ADMIN } });
    const both = sign({ uid, user: { uid, name: "x", role: ADMIN }, app: { id: randomUUID(), name: "x", may: "read", sites: null } });
    for (const as of [person, both, agent({}, { role: ADMIN }), undefined]) {
      const { status } = as ? await get("devices", {}, as) : await call("GET", "apps/v1/devices");
      assert.ok([401, 403].includes(status), String(status));
    }
    for (const odd of [{ id: "" }, { id: 5 }, { may: "all" }, { may: undefined }, { sites: "all" }, { sites: undefined }, { sites: ["not an id"] }, { name: undefined }])
      assert.equal((await get("", {}, app(odd))).status, 403, JSON.stringify(odd));
    const as = app({ may: "run" });
    const mine = (await routes()).filter(({ path }) => path.includes("apps/v1"));
    assert.equal(mine.length, 15);
    assert.deepEqual(mine.filter(({ method }) => method !== "GET").map(({ method, path }) => `${method} ${path}`), ["POST apps/v1/listeners/:name", "DELETE apps/v1/listeners/:name", "POST apps/v1/devices/:device/orders", "DELETE apps/v1/orders/:id"], "it changes nothing but its own listeners and orders");
    for (const { method, path } of await routes()) {
      if (path.includes("apps/v1") || method === "HEAD") continue;
      const { status, text } = await call(method, path.replace(/^\/+/, "").replace(/:\w+/g, randomUUID()), { as, ...(method !== "GET" && { body: {} }) });
      assert.ok([403, 404].includes(status), `${method} ${path} ${status} ${text.slice(0, 80)}`);
    }
    assert.equal((await ask("tools/list", {}, { as })).status, 403);
  });

  test("it hears who it is, and nothing keeps an answer for others", async () => {
    const id = randomUUID(), sites = [randomUUID()];
    const { app: me, hyphen, now } = await read("", {}, app({ id, sites, name: "Parabl" }));
    assert.deepEqual(me, { id, name: "Parabl", may: "read", sites });
    assert.match(hyphen.version, /^\d+\.\d+\.\d+/);
    assert.ok(Math.abs(Date.parse(now) - Date.now()) < 5000);
    const res = await fetch(`${JSON.parse(process.env.HYPHEN_TEST_STACK).api}apps/v1`, { headers: { authentication: `Bearer ${app()}` } });
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("sites, profiles and highlights, and only its own", async () => {
    const [river, farm] = [await siteOf(), await siteOf("Farm")];
    const [here, there, unused] = [await profileOf(), await profileOf(), await profileOf()];
    await onlineDevice({ site: river.id, profile: here.id });
    await createDevice({ site: river.id, profile: here.id });
    await createDevice({ site: farm.id, profile: there.id });
    const level = await highlightOf([{ profile: here.id, key: "l" }]);

    const as = app({ sites: [river.id] });
    assert.deepEqual(await read("sites", {}, as), [{ id: river.id, name: river.name, timezone: "America/Bogota", notes: null, devices: 2, online: 1 }]);
    assert.deepEqual(await read("profiles", {}, as), [{ id: here.id, name: here.name, devices: 2 }]);
    const everything = await read("profiles");
    assert.deepEqual([here, there, unused].map(({ id }) => everything.find((one) => one.id === id).devices), [2, 1, 0]);
    assert.ok((await read("sites")).some(({ id }) => id === farm.id));
    assert.deepEqual((await read("highlights", {}, as)).find(({ id }) => id === level.id), { id: level.id, name: level.name, unit: "m", decimals: 2 });
  });

  test("devices by page, and by what they are", async () => {
    const [site, other] = [await siteOf(), await siteOf()];
    const profile = await profileOf();
    const tag = randomUUID().slice(0, 8);
    // Two with the same name, capitals, and signs that mean something in a search.
    const names = ["b", "A", "a", "a", "C_1%", "d\"e", "é"].map((name) => `${tag} ${name}`);
    const made = [];
    for (const name of names) made.push(await createDevice({ name, site: site.id }));
    const on = await onlineDevice({ name: `${tag} on`, site: site.id, profile: profile.id, lat: 1.5, lng: -70.25, notes: "Behind the hut" });
    await createDevice({ name: `${tag} elsewhere`, site: other.id });

    const pages = await all("devices", { site: site.id, limit: "3" });
    assert.deepEqual(pages.map(({ length }) => length), [3, 3, 2]);
    assert.deepEqual(new Set(pages.flat().map(({ identity }) => identity)), new Set([...made, on].map(({ identity }) => identity)));
    const whole = await read("devices", { site: site.name.toUpperCase() });
    assert.deepEqual(whole.items, pages.flat());
    assert.equal(whole.next, null);

    const [one, ...rest] = (await read("devices", { site: site.id, online: "true" })).items;
    assert.equal(rest.length, 0);
    const { heardAt, ...known } = one;
    assert.ok(Math.abs(Date.parse(heardAt) - Date.now()) < 10_000);
    assert.deepEqual(known, {
      id: on.id, identity: on.identity, name: on.name, notes: "Behind the hut", online: true, lat: 1.5, lng: -70.25, elevation: null,
      site: { id: site.id, name: site.name, timezone: "America/Bogota" }, profile: { id: profile.id, name: profile.name },
    });
    assert.equal((await read("devices", { site: site.id, online: "false" })).items.length, 7);
    assert.deepEqual((await read("devices", { text: `${tag} C_1%` })).items.map(({ name }) => name), [`${tag} C_1%`]);
    assert.deepEqual((await read("devices", { text: `${tag} C_1_` })).items, []);
    assert.deepEqual((await read("devices", { profile: profile.name })).items.map(({ id }) => id), [on.id]);

    const as = app({ sites: [other.id] });
    assert.deepEqual((await read("devices", {}, as)).items.map(({ name }) => name), [`${tag} elsewhere`]);
    // It hears the same about what is elsewhere as about what isn't there.
    for (const [query, what] of [[{ site: site.id }, "site"], [{ site: "Nowhere" }, "site"], [{ profile: profile.name }, "profile"], [{ device: on.identity }, "device"]])
      await refused(404, new RegExp(`no ${what}`), "devices", query, as);
  });

  test("one device, with its sensors, functions and problems", async () => {
    const site = await siteOf();
    const sensor = await make("sensors", { name: "Snow pillow", identity: `snow_${randomUUID().slice(0, 6)}`, sensorType: "digital", pins: [], meta: {} });
    const device = await createDevice({ name: named("Hut"), site: site.id });
    await sql(`insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.id, sensor.id, `${sensor.identity}:0`]);
    const [gate, closed] = [`gate_${device.identity}`, `closed_${device.identity}`];
    await make("commanddescriptions", { type: "Function", name: gate, description: "Opens the gate", input: { kind: "choice", choices: [{ value: "1", label: "Open" }] }, confirm: "Water flows out" });
    await make("commanddescriptions", { type: "Function", name: closed, description: "For people", input: { kind: "none" }, agents: "never" });
    await sql(`insert into device_registration (identity, functions, variables, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.identity, JSON.stringify([gate, closed, "mystery"]), JSON.stringify(["odd"])]);
    await problem(device);

    const found = await read(`devices/${device.identity}`);
    assert.deepEqual(found.sensors, [{ key: `${sensor.identity}:0`, name: "Snow pillow", nickname: null }]);
    assert.deepEqual(found.functions, [
      { name: gate, description: "Opens the gate", input: { kind: "choice", choices: [{ value: "1", label: "Open" }] }, warning: "Water flows out", forApps: true },
      { name: closed, description: "For people", input: { kind: "none" }, warning: null, forApps: false },
      { name: "mystery", description: null, input: null, warning: null, forApps: true },
    ]);
    assert.deepEqual(found.variables, [{ name: "odd", description: null, unit: null }]);
    assert.deepEqual(found.problems.map(({ kind, detail, endedAt }) => ({ kind, detail, endedAt })), [{ kind: "battery", detail: { value: 21, below: 30 }, endedAt: null }]);
    for (const by of [device.id, encodeURIComponent(device.name.toUpperCase())]) assert.equal((await read(`devices/${by}`)).identity, device.identity);

    await createDevice({ name: device.name });
    await refused(409, /Several devices.*identity/, `devices/${encodeURIComponent(device.name)}`);
    await refused(404, /no device/, `devices/${device.identity}`, {}, app({ sites: [(await siteOf()).id] }));
  });

  test("past readings: every one once, in both directions, also those of the same moment", async () => {
    const profile = await profileOf();
    const level = await highlightOf([{ profile: profile.id, key: "l", scale: 0.001, noReading: [-9999] }]);
    const site = await siteOf();
    const device = await createDevice({ name: named("Gauge"), site: site.id, profile: profile.id });
    const sent = "2026-03-01T08:00:00+0800";
    await reading(device.identity, { date: sent, payload: { l: 1234 } });
    await reading(device.identity, { date: sent, stale: true, payload: { l: -9999 } });
    await reading(device.identity, { payload: { l: 3 } }, `Hy/Post/Maintain/${device.identity}`);
    await reading(device.identity, { date: 1772323200, payload: { l: 4 } });
    // What isn't a reading, and what isn't JSON.
    await deviceMessage(`Hy/Post/Heartbeat/${device.identity}`, JSON.stringify({ device: device.identity }));
    await sql(`insert into device_streams (device, topic, payload, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.identity, `Hy/Post/Text/${device.identity}`, "hello"]);
    await sql(`insert into device_streams (device, topic, payload, created_at, updated_at) select $1, 'Hy/Post/Old', '{"payload":{"l":5}}', timestamptz '2026-01-01T00:00:00.123456Z' + (n / 4) * interval '1 microsecond', now() from generate_series(0, 11) n`, [device.identity]);

    const path = `devices/${device.identity}/readings`;
    const newest = (await all(path, { limit: "5" })).flat();
    assert.equal(newest.length, 17);
    assert.equal(new Set(newest.map(({ id }) => id)).size, 17);
    const oldest = (await all(path, { limit: "5", order: "oldest" })).flat();
    assert.deepEqual(oldest.map(({ id }) => id), newest.map(({ id }) => id).reverse());

    const [text, seconds, maintenance, late, first] = newest;
    assert.deepEqual([text.content, text.values, text.measuredAt], ["hello", [], null]);
    assert.equal(seconds.measuredAt, "2026-03-01T00:00:00.000Z");
    assert.deepEqual([maintenance.maintenance, maintenance.late, maintenance.measuredAt], [true, false, null]);
    assert.deepEqual([late.late, late.values[0].value], [true, null]);
    const { id, receivedAt, ...rest } = first;
    assert.ok(id && Date.parse(receivedAt));
    assert.deepEqual(rest, {
      device: { id: device.id, identity: device.identity, name: device.name, site: site.id },
      measuredAt: "2026-03-01T00:00:00.000Z", late: false, maintenance: false, topic: `Hy/Post/Reading/${device.identity}`,
      values: [{ highlight: level.id, name: level.name, unit: "m", value: 1.234 }],
      content: { device: device.identity, date: sent, payload: { l: 1234 } },
    });
    const old = await read(path, { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", order: "oldest" });
    assert.equal(old.items.length, 12);
    assert.equal(old.next, null);
  });

  test("the latest of each highlight, wherever it is in the last messages", async () => {
    const [profile, site] = [await profileOf(), await siteOf()];
    const [level, rain] = [await highlightOf([{ profile: profile.id, key: "l" }]), await highlightOf([{ profile: profile.id, key: "r" }], { unit: "mm" })];
    const split = await onlineDevice({ name: named("A split"), site: site.id, profile: profile.id });
    await reading(split.identity, { payload: { l: 1 } });
    await reading(split.identity, { payload: { r: 7 } });
    // It catches up, and the older values don't take the place of the new ones.
    await reading(split.identity, { stale: true, payload: { l: 99, r: 99 } });
    const caught = await createDevice({ name: named("B only late"), site: site.id, profile: profile.id });
    await reading(caught.identity, { stale: true, payload: { l: 5 } });
    const none = await createDevice({ name: named("C none"), site: site.id });

    const { items } = await read("latest", { site: site.id });
    assert.deepEqual(items.map(({ device }) => device.id), [split.id, caught.id, none.id]);
    const short = ({ values }) => values.map(({ highlight, value, unit, late }) => ({ highlight, value, unit, late }));
    assert.deepEqual(new Set(short(items[0])), new Set([{ highlight: level.id, value: 1, unit: "m", late: false }, { highlight: rain.id, value: 7, unit: "mm", late: false }]));
    assert.deepEqual(items[0].reading.content.payload, { r: 7 });
    assert.deepEqual([short(items[1]), items[1].reading.late], [[{ highlight: level.id, value: 5, unit: "m", late: true }], true]);
    assert.deepEqual([items[2].values, items[2].reading], [[], null]);
    assert.ok(Date.parse(items[0].values[0].receivedAt));

    const only = await read("latest", { site: site.id, highlight: rain.name });
    assert.deepEqual(only.items.map(({ device }) => device.id), [split.id, caught.id]);
    assert.deepEqual(short(only.items[0]), [{ highlight: rain.id, value: 7, unit: "mm", late: false }]);
    assert.deepEqual((await all("latest", { site: site.id, limit: "2" })).map(({ length }) => length), [2, 1]);
    await refused(404, /no highlight/, "latest", { highlight: "Nothing" });
  });

  test("problems, the open ones first of all", async () => {
    const [site, other] = [await siteOf(), await siteOf()];
    const [one, two] = [await createDevice({ site: site.id }), await createDevice({ site: other.id })];
    for (const hours of [5, 3, 1]) await problem(one, { hours });
    await problem(one, { hours: 9, ended: true });
    await problem(two);
    const as = app({ sites: [site.id] });
    const open = (await all("problems", { limit: "2" }, as)).flat();
    assert.equal(open.length, 3);
    assert.deepEqual(open.map(({ startedAt }) => startedAt), open.map(({ startedAt }) => startedAt).sort().reverse());
    assert.deepEqual(open[0].device, { id: one.id, identity: one.identity, name: one.name, site: site.id });
    const every = (await read("problems", { open: "false" }, as)).items;
    assert.equal(every.length, 4);
    assert.ok(Date.parse(every[3].endedAt));
    assert.equal((await read("problems", { device: two.identity })).items.length, 1);
  });

  test("a mistake gets a sentence that says what to change", async () => {
    const { identity } = await createDevice();
    const path = `devices/${identity}/readings`;
    for (const [where, query, words] of [
      ["devices", { sites: "x" }, /no "sites"/], ["", { x: "1" }, /no "x"/], ["sites", { limit: "5" }, /no "limit"/], [`devices/${identity}`, { limit: "5" }, /no "limit"/],
      ["devices", { limit: "0" }, /1 to 500/], ["devices", { limit: "501" }, /1 to 500/], ["devices", { limit: "a" }, /1 to 500/], ["latest", { limit: "201" }, /1 to 200/],
      ["devices", { online: "yes" }, /true or false/], ["devices", { cursor: "abc" }, /"next"/], ["devices", { cursor: Buffer.from('["a"]').toString("base64url") }, /"next"/],
      [path, { from: "yesterday" }, /moment/], [path, { to: "2026-01-01" }, /moment/], [path, { from: "2026-13-01T00:00:00Z" }, /moment/], [path, { order: "up" }, /newest or oldest/],
      [path, { cursor: Buffer.from(`["2026-01-01","${randomUUID()}"]`).toString("base64url") }, /"next"/],
    ]) await refused(400, words, where, query);
    const twice = await call("GET", "apps/v1/devices?site=a&site=b", { as: app() });
    assert.deepEqual([twice.status, twice.json.message], [400, '"site" is one text']);
    await refused(404, /no device/, `devices/${encodeURIComponent("' or 1=1 --")}`);
  });

  test("an app that asks too often hears when to come back, and others go on", async () => {
    const id = randomUUID(), as = app({ id });
    const url = `${JSON.parse(process.env.HYPHEN_TEST_STACK).api}apps/v1`;
    const ask = () => fetch(url, { headers: { authentication: `Bearer ${as}` } });
    // Early in a minute, so the count doesn't start again in the middle.
    if (Date.now() % 60_000 > 40_000) await new Promise((r) => setTimeout(r, 60_100 - (Date.now() % 60_000)));
    const said = [];
    for (let i = 0; i < 13; i++) said.push(...(await Promise.all(Array.from({ length: 50 }, async () => { const res = await ask(); await res.arrayBuffer(); return res; }))));
    assert.deepEqual([said.filter(({ status }) => status === 200).length, said.filter(({ status }) => status === 429).length], [600, 50]);
    const last = await ask();
    const seconds = Number(last.headers.get("retry-after"));
    assert.ok(seconds >= 1 && seconds <= 60, String(seconds));
    assert.match((await last.json()).message, /600 times a minute/);
    await read("");
  });
});
