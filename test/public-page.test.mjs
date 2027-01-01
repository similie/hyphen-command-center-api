// What people without an account see of a device, and what they never see.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, countHours, createDevice, make, reading, sign, sql, until } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;
const visitor = (key) => sign({ page: key }, "1m");
const see = (key, what = "shown", query) => call("GET", `publicpages/${what}`, { as: visitor(key), query });
const save = (device, body, as = ADMIN) => call("PUT", `publicpages/device/${device.id}`, { as, body });

/** A station with a level and rain, and a page for it. */
const station = async (page) => {
  const profile = await make("deviceprofiles", { name: named("Logger") }, USER_MANAGER);
  const site = await make("sites", { name: named("Secret valley"), timezone: "Asia/Kathmandu" });
  const device = await createDevice({ name: named("Station"), profile: profile.id, site: site.id, lat: 27.71234, lng: 85.31234, notes: "The key is under the stone" });
  const highlight = (name, key, rest) => make("highlights", { name: named(name), unit: "m", decimals: 2, show: "line", sources: [{ profile: profile.id, key, noReading: [-9999] }], ...rest }, USER_MANAGER);
  const [level, rain, battery] = [await highlight("Level", "v"), await highlight("Rain", "r", { unit: "mm", show: "bar" }), await highlight("Battery", "b", { show: "number" })];
  const id = (one, key) => `${one.id} * ${key}`;
  const made = { ...device, profile: profile.id, site: site.id, highlights: { level, rain, battery }, ids: { level: id(level, "v"), rain: id(rain, "r"), battery: id(battery, "b") } };
  if (!page) return made;
  const res = await save(made, { open: true, title: "The river", readings: [{ id: made.ids.level }, { id: made.ids.rain, name: "Udan" }], ...page });
  assert.equal(res.status, 200, res.text);
  return { ...made, key: res.json.key };
};
const shown = async (key) => {
  const res = await see(key);
  assert.equal(res.status, 200, res.text);
  return res.json;
};

describe("public pages", { concurrency: 6 }, () => {
  test("no device has one until an admin makes it", async () => {
    const device = await station();
    const before = await call("GET", `publicpages/device/${device.id}`, { as: MANAGER });
    assert.deepEqual(before.json, { key: null, open: false, title: device.name, about: null, readings: [] });
    const body = { open: true, title: "  The river  ", about: " First line\nSecond line ", readings: [{ id: device.ids.rain, name: " Udan " }, { id: device.ids.level }] };
    assert.equal((await save(device, body, USER_MANAGER)).status, 403);
    assert.equal((await sql("select count(*)::int as n from public_page where device = $1", [device.id]))[0].n, 0);
    const { status, json } = await save(device, body);
    assert.equal(status, 200);
    assert.match(json.key, /^[2-9a-km-np-z]{16}$/);
    assert.deepEqual(json, { key: json.key, open: true, title: "The river", about: "First line\nSecond line", readings: [{ id: device.ids.rain, name: "Udan" }, { id: device.ids.level }] });
    assert.deepEqual((await call("GET", `publicpages/device/${device.id}`, { as: MANAGER })).json, json);
    const page = await shown(json.key);
    assert.deepEqual([page.title, page.about, page.readings.map(({ name }) => name)], ["The river", "First line\nSecond line", ["Udan", device.highlights.level.name]]);
  });

  test("switched off is closed at once, and the same link works when it is on again", async () => {
    const device = await station({});
    assert.equal((await see(device.key)).status, 200);
    const [mark] = (await shown(device.key)).readings;
    assert.equal((await see(device.key, "history", { reading: mark.id, range: "day" })).status, 200);
    const rest = { title: "The river", readings: [{ id: device.ids.level }] };
    assert.equal((await save(device, { open: false, ...rest })).json.key, device.key);
    assert.equal((await see(device.key)).status, 404);
    assert.equal((await see(device.key, "history", { reading: mark.id, range: "day" })).status, 404);
    await save(device, { open: true, ...rest });
    assert.equal((await shown(device.key)).title, "The river");
  });

  test("a new link takes the place of the one before", async () => {
    const device = await station({});
    assert.equal((await call("POST", `publicpages/device/${device.id}/link`, { as: USER_MANAGER })).status, 403);
    const { json } = await call("POST", `publicpages/device/${device.id}/link`, { as: ADMIN });
    assert.notEqual(json.key, device.key);
    assert.equal(json.open, true);
    assert.equal((await see(device.key)).status, 404);
    assert.equal((await see(json.key)).status, 200);
    const none = await station();
    assert.equal((await call("POST", `publicpages/device/${none.id}/link`, { as: ADMIN })).json.key, null);
  });

  test("nothing in it says which device it is, or where", async () => {
    const device = await station({ about: "Measured at the bridge" });
    await reading(device.identity, { payload: { v: 1.5, r: 0.2, b: 3.91, other: "a secret of the message" } });
    const page = await see(device.key);
    const { readings } = page.json;
    const graph = await see(device.key, "history", { reading: readings[0].id, range: "day" });
    assert.deepEqual(readings.map(({ value }) => value), [1.5, 0.2]);
    assert.deepEqual(Object.keys(page.json).sort(), ["about", "heard", "readings", "silent", "title", "zone"]);
    assert.deepEqual(Object.keys(readings[0]).sort(), ["at", "decimals", "id", "name", "show", "unit", "value"]);
    const { highlights, ids } = device;
    const [site] = await sql("select name from site where id = $1", [device.site]);
    const never = [device.id, device.identity, device.name, device.profile, device.site, site.name, device.notes, "27.7", "85.3", device.key, "secret", "3.91", "payload", ...Object.values(ids), ...Object.values(highlights).map(({ id }) => id)];
    for (const { text } of [page, graph]) for (const one of never) assert.ok(!text.includes(one), `${one} is in ${text.slice(0, 200)}`);
  });

  test("the last values are those of the device page, and maintenance stays inside", async () => {
    const device = await station({ readings: [] , open: false });
    const all = Object.values(device.ids).map((id) => ({ id }));
    await save(device, { open: true, title: "The river", readings: all });
    const empty = await shown(device.key);
    assert.deepEqual(empty.readings.map(({ value, at }) => [value, at]), [[null, null], [null, null], [null, null]]);
    assert.equal(empty.silent, true);
    await reading(device.identity, { payload: { v: 1, b: 4 } });
    await reading(device.identity, { payload: { v: 2, r: -9999 } });
    await reading(device.identity, { payload: { v: 77 } }, `Hy/Post/Maintain/${device.identity}`);
    // Saving again is the quickest way past the answer that is kept.
    await save(device, { open: true, title: "The river", readings: all });
    const page = await shown(device.key);
    assert.deepEqual(page.readings.map(({ value }) => value), [2, null, 4], "a battery that was in the message before counts too");
    assert.ok(page.readings.every(({ at }) => Math.abs(at - Date.now()) < MINUTE));
    assert.equal(page.silent, false);
    assert.ok(Math.abs(page.heard - Date.now()) < MINUTE);
    assert.equal(page.zone, "Asia/Kathmandu");
  });

  test("a reading that comes late isn't the last one", async () => {
    const device = await station({});
    const at = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();
    await reading(device.identity, { date: at(1), payload: { v: 5 } });
    await reading(device.identity, { date: at(300), payload: { v: 3, stale: true } });
    const [level] = (await shown(device.key)).readings;
    assert.equal(level.value, 5);
  });

  test("the settings of the sensor on this device count, and what is hidden there is gone here", async () => {
    const device = await station({});
    await reading(device.identity, { payload: { v: 2, r: 1 } });
    const set = (overrides) => call("PUT", "devices/sensor-setting", { as: MANAGER, body: { deviceId: device.id, key: "*", overrides } });
    const again = () => save(device, { open: true, title: "The river", readings: [{ id: device.ids.level }, { id: device.ids.rain }] });
    assert.equal((await set({ v: { scale: -1, offset: 10, label: "Water" } })).status, 200);
    await again();
    const [level] = (await shown(device.key)).readings;
    assert.deepEqual([level.name, level.value], ["Water", 8]);
    await set({ v: { show: "hidden" } });
    await sql("update public_page set updated_at = now() where device = $1", [device.id]);
    assert.deepEqual((await shown(device.key)).readings.map(({ name }) => name), [device.highlights.rain.name]);
    assert.equal((await see(device.key, "history", { reading: level.id, range: "day" })).status, 404);
  });

  test("a highlight that was deleted leaves the rest of the page", async () => {
    const device = await station({});
    assert.equal((await call("DELETE", `highlights/${device.highlights.level.id}`, { as: USER_MANAGER })).status, 200);
    assert.deepEqual((await shown(device.key)).readings.map(({ name }) => name), ["Udan"]);
  });

  test("its graphs are those of the device page", async () => {
    const device = await station({});
    const messages = Array.from({ length: 300 }, (_, i) => ({ at: new Date(Date.now() - i * 7 * HOUR).toISOString(), v: Math.sin(i), r: i % 3 }));
    await sql(
      `insert into device_streams (device, topic, payload, created_at, updated_at)
       select $1::varchar, 'Hy/Post/Reading/' || $1::varchar, convert_to(jsonb_build_object('payload', m - 'at')::text, 'UTF8'), (m ->> 'at')::timestamptz, now() from jsonb_array_elements($2::jsonb) m`,
      [device.identity, JSON.stringify(messages)],
    );
    await sql(`do $$ begin perform pg_advisory_xact_lock(1798443307); delete from reading_fill where device = '${device.id}'; end $$`);
    await until("the hours are counted", async () => {
      await countHours();
      const fills = await sql("select done_at from reading_fill where device = $1", [device.id]);
      return fills.length === 1 && fills[0].done_at;
    });
    const { readings } = await shown(device.key);
    for (const [i, id] of [device.ids.level, device.ids.rain].entries()) {
      for (const query of [{ range: "week" }, { range: "month" }, { range: "year" }, { range: "month", on: new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10) }]) {
        const mine = await see(device.key, "history", { ...query, reading: readings[i].id });
        const theirs = await call("GET", "devices/history", { as: VISITOR, query: { ...query, device: device.id, reading: id } });
        const { device: _device, reading: _reading, ...expected } = theirs.json;
        assert.deepEqual(mine.json, expected);
        assert.ok(mine.json.value.some((value) => value !== null));
      }
    }
  });

  test("answers are kept for a moment, and a change by an admin shows at once", async () => {
    const device = await station({});
    await reading(device.identity, { payload: { v: 1 } });
    const [{ id }] = (await shown(device.key)).readings;
    const points = async () => (await see(device.key, "history", { reading: id, range: "day" })).json.at.length;
    assert.equal(await points(), 1);
    await reading(device.identity, { payload: { v: 2 } });
    assert.equal(await points(), 1);
    assert.equal((await shown(device.key)).readings[0].value, 1);
    await save(device, { open: true, title: "Changed", readings: [{ id: device.ids.level }] });
    const page = await shown(device.key);
    assert.deepEqual([page.title, page.readings[0].value, page.readings[0].id], ["Changed", 2, id]);
    assert.equal(await points(), 2);
  });

  test("somebody who asks for every day there was is stopped, and what others look at is still there", async () => {
    const [device, other] = [await station({}), await station({})];
    const [{ id }] = (await shown(device.key)).readings;
    const day = (i) => new Date(Date.now() - i * DAY).toISOString().slice(0, 10);
    assert.equal((await see(device.key, "history", { reading: id, range: "week" })).status, 200);
    const found = [];
    for (let i = 1; i <= 520; i += 40) found.push(...(await Promise.all(Array.from({ length: 40 }, (_, n) => see(device.key, "history", { reading: id, range: "day", on: day(i + n) })))).map(({ status }) => status));
    assert.ok(found.includes(200) && found.includes(429), [...new Set(found)].join());
    assert.equal((await see(device.key, "history", { reading: id, range: "week" })).status, 200);
    assert.equal((await see(other.key)).status, 200, "another page has nothing to do with it");
  });

  test("a page that can't be right isn't saved", async () => {
    const device = await station();
    const other = await station();
    const good = { open: true, title: "The river", readings: [{ id: device.ids.level }] };
    const wrong = [
      undefined, [], { ...good, title: " " }, { ...good, title: "x".repeat(81) }, { ...good, about: "x".repeat(1001) }, { ...good, open: "yes" }, { ...good, open: undefined },
      { ...good, readings: [] }, { ...good, readings: "all" }, { ...good, readings: [device.ids.level] }, { ...good, readings: [{ id: "x" }] }, { ...good, readings: [{ id: device.ids.level, unit: "m" }] },
      { ...good, readings: [{ id: device.ids.level }, { id: device.ids.level, name: "Again" }] }, { ...good, readings: [{ id: device.ids.level, name: "x".repeat(61) }] },
      { ...good, readings: Array.from({ length: 13 }, () => ({ id: device.ids.level })) }, { ...good, key: "mine" },
    ];
    for (const body of wrong) assert.equal((await save(device, body)).status, 400, JSON.stringify(body)?.slice(0, 80));
    assert.equal((await save(device, { ...good, readings: [{ id: other.ids.level }] })).status, 404, "a value of another device");
    assert.equal((await save({ id: randomUUID() }, good)).status, 404);
    assert.equal((await save({ id: "x" }, good)).status, 404);
    assert.equal((await sql("select count(*)::int as n from public_page where device = $1", [device.id]))[0].n, 0);
    assert.equal((await save(device, { ...good, open: false, readings: [] })).status, 200, "a closed one can wait for its values");
  });

  test("a question that can't be right gets no answer", async () => {
    const [device, other] = [await station({}), await station({})];
    const [{ id }] = (await shown(device.key)).readings;
    const [theirs] = (await shown(other.key)).readings;
    const ask = async (query) => (await see(device.key, "history", query)).status;
    assert.equal(await ask({ reading: theirs.id, range: "day" }), 404);
    assert.equal(await ask({ reading: device.ids.level, range: "day" }), 404);
    assert.equal(await ask({ range: "day" }), 404);
    for (const query of [{}, { range: "decade" }, { range: "day", on: "2026-02-31" }, { range: "day", on: "x".repeat(5000) }, { range: "day", on: "2999-01-01" }]) assert.equal(await ask({ reading: id, ...query }), 400, JSON.stringify(query).slice(0, 60));
    for (const key of ["", "x", "2".repeat(16), "2".repeat(17), "' or 1=1 --", device.id]) assert.ok([403, 404].includes((await see(key)).status), key);
    assert.equal((await call("GET", "publicpages/shown", { as: sign({ page: device.key }, "-1s") })).status, 401);
  });

  test("it goes with its device", async () => {
    const device = await station({});
    assert.equal((await call("DELETE", `devices/${device.id}`, { as: ADMIN })).status, 200);
    assert.equal((await see(device.key)).status, 404);
    assert.equal((await sql("select count(*)::int as n from public_page where key = $1", [device.key]))[0].n, 0);
  });

  test("two admins who save at once make one page", async () => {
    const device = await station();
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => save(device, { open: true, title: `Title ${i}`, readings: [{ id: device.ids.level }] })));
    assert.deepEqual(all.map(({ status }) => status), Array(8).fill(200));
    assert.equal(new Set(all.map(({ json }) => json.key)).size, 1);
  });
});
