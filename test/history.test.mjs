// Looking back. What the API says is compared with a slow and simple count of the same messages.
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, countHours, createDevice, deviceMessage, forgetOld, make, sql, until } from "./support/api.mjs";

const { VISITOR, GUEST, USER_MANAGER, ADMIN } = ROLE;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;

/** A device of its own profile, with one highlight for "v" unless the test wants others. */
const station = async ({ timezone, hours, ...highlight } = {}) => {
  const profile = await make("deviceprofiles", { name: named("Logger") }, USER_MANAGER);
  const site = timezone && (await make("sites", { name: named("Place"), timezone }));
  const device = await createDevice({ profile: profile.id, ...(site && { site: site.id }) });
  if (hours !== undefined) await sql("update device set tz_offset_hours = $2 where id = $1", [device.id, hours]);
  const shown = await make("highlights", { name: named("Level"), unit: "m", decimals: 2, show: "line", sources: [{ profile: profile.id, key: "v", noReading: [-9999] }], ...highlight }, USER_MANAGER);
  return { ...device, profile: profile.id, site: site?.id, highlight: shown, reading: `${shown.id} * v` };
};
const ask = (device, query) => call("GET", "devices/history", { as: VISITOR, query: { device: device.id, reading: device.reading, ...query } });
const look = async (device, query) => {
  const res = await ask(device, query);
  assert.equal(res.status, 200, res.text);
  return res.json;
};
/** As they are stored by an older version: without an event. */
const stored = async (device, messages, topic = "Reading") => {
  for (let i = 0; i < messages.length; i += 5000)
    await sql(
      `insert into device_streams (device, topic, payload, created_at, updated_at)
       select $1, $2, convert_to(m ->> 'text', 'UTF8'), (m ->> 'at')::timestamptz, now() from jsonb_array_elements($3::jsonb) m`,
      [device.identity, `Hy/Post/${topic}/${device.identity}`, JSON.stringify(messages.slice(i, i + 5000).map(({ at, content }) => ({ at: new Date(at).toISOString(), text: typeof content === "string" ? content : JSON.stringify(content) })))],
    );
  // Another test can have counted this device already, when it had nothing yet, or is at it right now.
  await sql(`do $$ begin perform pg_advisory_xact_lock(1798443307); delete from reading_fill where device = '${device.id}'; end $$`);
};
// The devices of the other tests are waiting to be counted too, one after another.
before(() => countHours());
const counted = (device) =>
  until("the hours are counted", async () => {
    await countHours();
    const [{ behind }] = await sql(`select (select count(*)::int from event where place > (select place from reading_fill where device is null)) as behind`);
    const fills = await sql("select done_at from reading_fill where device = $1", [device.id]);
    return !behind && fills.length === 1 && fills[0].done_at;
  });
const hoursOf = (device) => sql("select h.* from reading_hour h join reading_fill f on f.id = h.fill where f.device = $1 order by hour", [device.id]);
const iso = (at, zone) => {
  const clock = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" }).formatToParts(at).map((p) => [p.type, p.value]));
  return { date: `${clock.year}-${clock.month}-${clock.day}`, month: `${clock.year}-${clock.month}`, hour: `${clock.year}-${clock.month}-${clock.day} ${clock.hour}` };
};
const near = (a, b, why) => assert.ok(a === b || Math.abs(a - b) < 0.011, `${why}: ${a} and ${b}`);
const sum = (list) => list.reduce((a, b) => a + b, 0);
const group = (list, by) => list.reduce((all, one) => all.set(by(one), [...(all.get(by(one)) ?? []), one]), new Map());

describe("looking back at a reading", { concurrency: 6 }, () => {
  const zones = [
    ["Asia/Dili", "2026-03-10"],
    ["Asia/Kathmandu", "2026-03-10"],
    // Clocks change in these weeks: in the night, at midnight, and by half an hour.
    ["America/New_York", "2026-03-10"],
    ["Europe/Lisbon", "2025-10-26"],
    ["America/Havana", "2026-03-08"],
    ["Asia/Beirut", "2026-03-29"],
    ["Australia/Lord_Howe", "2026-04-05"],
    ["Australia/Lord_Howe", "2025-10-05"],
    ["America/St_Johns", "2025-11-02"],
  ];
  for (const [timezone, day] of zones) {
    test(`days, weeks and months are those of ${timezone}, around ${day}`, async () => {
      const level = await station({ timezone });
      const rain = { ...level, ...(await (async () => {
        const highlight = await make("highlights", { name: named("Rain"), unit: "mm", decimals: 2, show: "bar", sources: [{ profile: level.profile, key: "r" }] }, USER_MANAGER);
        return { highlight, reading: `${highlight.id} * r` };
      })()) };
      assert.deepEqual([level.highlight.overTime, rain.highlight.overTime], ["average", "total"]);
      const middle = Date.parse(day), readings = [];
      for (let at = middle - 36 * DAY; at < middle + 36 * DAY; at += 27 * MINUTE) readings.push({ at, v: Math.round(Math.sin(at / DAY) * 1000) / 100, r: Math.round(Math.random() * 20) / 10 });
      await stored(level, readings.map(({ at, v, r }) => ({ at, content: { payload: { v, r } } })));
      await counted(level);

      const week = await look(level, { range: "week", on: day });
      assert.equal(new Date(week.on).getUTCDay(), 1, "a week starts on Monday");
      assert.equal(week.zone, timezone);
      assert.equal(week.step, "hour");
      const byHour = group(readings, ({ at }) => iso(at, timezone).hour);
      assert.equal(iso(week.from, timezone).date, week.on);
      assert.equal(iso(week.from - 1, timezone).date < week.on, true);
      assert.equal(iso(week.to, timezone).date, new Date(Date.parse(week.on) + 7 * DAY).toISOString().slice(0, 10));
      if (!timezone.includes("Lord_Howe")) {
        for (const [i, at] of week.at.entries()) {
          const inside = readings.filter((one) => one.at >= at && one.at < at + HOUR);
          near(week.value[i], inside.length ? sum(inside.map(({ v }) => v)) / inside.length : null, new Date(at).toISOString());
          near(week.low[i], Math.min(...inside.map(({ v }) => v)), "the lowest");
        }
      }

      for (const on of [day, day.slice(0, 7) + "-01"]) {
        const month = await look(level, { range: "month", on });
        assert.equal(month.on, day.slice(0, 7) + "-01");
        assert.equal(month.step, "day");
        assert.equal(month.at.length, new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7), 0)).getUTCDate());
        for (const [i, at] of month.at.entries()) {
          const { date } = iso(at, timezone);
          assert.equal(Number(date.slice(8)), i + 1, "one for each day");
          const hours = [...byHour].filter(([hour]) => hour.startsWith(date)).map(([, list]) => list.map(({ v }) => v));
          // An hour that the clock shows twice is two hours.
          if (hours.length === 24 && month.at[i + 1] - at === DAY) near(month.value[i], sum(hours.map((h) => sum(h) / h.length)) / 24, date);
          near(month.low[i], Math.min(...hours.flat()), `the lowest of ${date}`);
          near(month.high[i], Math.max(...hours.flat()), `the highest of ${date}`);
        }
      }
      const byDate = group(readings, ({ at }) => iso(at, timezone).date);
      const wet = await look(rain, { range: "month", on: day });
      for (const [i, at] of wet.at.entries()) near(wet.value[i], sum(byDate.get(iso(at, timezone).date).map(({ r }) => r)), iso(at, timezone).date);
      assert.equal(wet.low, undefined);
      const byMonth = group(readings, ({ at }) => iso(at, timezone).month);
      const year = await look(rain, { range: "year", on: day });
      assert.deepEqual([year.on, year.step, year.at.length], [`${day.slice(0, 4)}-01-01`, "month", 12]);
      for (const [i, at] of year.at.entries()) {
        const { month } = iso(at, timezone);
        assert.equal(month, `${day.slice(0, 4)}-${String(i + 1).padStart(2, "0")}`);
        const all = byMonth.get(month);
        near(year.value[i], all ? sum(all.map(({ r }) => r)) : null, month);
      }
      near(year.whole.value, sum(readings.filter(({ at }) => iso(at, timezone).date.startsWith(day.slice(0, 4))).map(({ r }) => r)), "the whole year");
      const one = await look(level, { range: "day", on: day });
      assert.deepEqual(one.at, readings.filter(({ at }) => iso(at, timezone).date === day).map(({ at }) => at), "a day has the readings themselves");
      assert.equal(one.step, "reading");
      const hourly = await look(rain, { range: "day", on: day });
      near(sum(hourly.value), sum(byDate.get(day).map(({ r }) => r)), "a day of rain, by the hour");
    });
  }

  test("going back and on again", async () => {
    const device = await station({ timezone: "Asia/Makassar" });
    const now = Date.now();
    await stored(device, Array.from({ length: 1000 }, (_, i) => ({ at: now - i * 11 * HOUR, content: { payload: { v: i } } })));
    await counted(device);
    for (const range of ["day", "week", "month", "year"]) {
      const latest = await look(device, { range });
      assert.deepEqual([latest.on, latest.after], [null, null]);
      assert.ok(latest.to >= now - MINUTE, range);
      const steps = [latest];
      while (steps.at(-1).before) steps.push(await look(device, { range, on: steps.at(-1).before }));
      assert.equal(steps[1].after, "now");
      for (const [i, step] of steps.slice(2).entries()) {
        assert.equal(step.after, steps[i + 1].on);
        assert.equal(step.to, steps[i + 1].from, "nothing in between is left out");
      }
      const first = steps.at(-1);
      assert.ok(first.from <= now - 999 * 11 * HOUR && first.to > now - 999 * 11 * HOUR, `back to the first reading, by ${range}`);
      if (range === "week") assert.ok(steps.length > 60);
      if (range === "day" && steps.length > 3) assert.ok(first.at.length >= 1);
    }
    const spans = { day: 1, week: 7, month: 30 };
    for (const [range, days] of Object.entries(spans)) {
      const { from, to } = await look(device, { range });
      assert.ok(to - from <= days * DAY && to - from > (days - 1) * DAY, `${range}: ${(to - from) / DAY}`);
    }
    assert.equal(iso((await look(device, { range: "year" })).from, "Asia/Makassar").date.slice(8), "01");
  });

  test("a reading that comes late goes to when it was measured, once, and not when that can't be", async () => {
    const device = await station({ timezone: "Asia/Dili", show: "bar" });
    const noon = Date.parse("2026-06-10T03:00:00Z"); // 12:00 there
    const date = (at) => new Date(at + 9 * HOUR).toISOString().slice(0, 19) + "+0900";
    const late = (at, v, arrives, more) => ({ at: arrives, content: { date: date(at), stale: true, payload: { v }, ...more } });
    await stored(device, [
      { at: noon + 300, content: { date: date(noon), payload: { v: 1 } } },
      late(noon + HOUR, 2, noon + 3 * DAY),
      // Sent again, as an old firmware did, and with an id that differs.
      late(noon + HOUR, 2, noon + 3 * DAY + 5000, { __id: "b" }),
      late(noon + HOUR, 2, noon + 9 * DAY, { __id: "c" }),
      // Another one of the same moment isn't the same.
      late(noon + HOUR, 4, noon + 3 * DAY + 9000),
      // The clock was wrong: measured after it arrived, or in 1970. Kept for later, so nobody knows when it was.
      late(noon + 20 * DAY, 100, noon + 4 * DAY),
      late(-9 * HOUR, 100, noon + 4 * DAY),
      // Not kept for later, so it was just now.
      { at: noon + 4 * DAY, content: { date: date(noon + 20 * DAY), payload: { v: 8 } } },
      { at: noon + 4 * DAY + HOUR, content: { date: "1970-01-01T00:00:10+0900", payload: { v: 16 } } },
    ]);
    await counted(device);
    const month = await look(device, { range: "month", on: "2026-06-01" });
    const days = Object.fromEntries(month.at.map((at, i) => [new Date(at + 9 * HOUR).getUTCDate(), month.value[i]]).filter(([, v]) => v !== null));
    assert.deepEqual(days, { 10: 7, 14: 24 });
    // The day itself finds it too, although it was stored days later.
    await call("PUT", `highlights/${device.highlight.id}`, { as: USER_MANAGER, body: { overTime: "average" } });
    const day = await look(device, { range: "day", on: "2026-06-10" });
    assert.deepEqual(day.at.map((at, i) => [(at - noon) / HOUR, day.value[i]]), [[0, 1], [1, 2], [1, 4]]);
    assert.deepEqual((await look(device, { range: "day", on: "2026-06-13" })).at, []);
  });

  test("no reading is no value, and the same number can be one for another highlight", async () => {
    const device = await station({ timezone: "UTC" });
    const plain = await make("highlights", { name: named("Plain"), unit: "", decimals: 0, show: "line", sources: [{ profile: device.profile, key: "v" }] }, USER_MANAGER);
    const at = Date.parse("2026-05-05T10:00:00Z");
    await stored(device, [[0, 10], [1, -9999], [2, 20], [60, -9999], [61, -9999], [120, 99], [180, 6]].map(([minutes, v]) => ({ at: at + minutes * MINUTE, content: { payload: { v } } })));
    await stored(device, [{ at: at + 3 * MINUTE, content: { payload: { v: 5000 } } }], "Maintain");
    await counted(device);
    const hoursIn = async (reading) => {
      const week = await look({ ...device, reading }, { range: "week", on: "2026-05-05" });
      return week.at.flatMap((t, i) => (t >= at && t < at + 4 * HOUR ? [[week.value[i], week.low[i], week.high[i]]] : []));
    };
    assert.deepEqual(await hoursIn(device.reading), [[15, 10, 20], [null, null, null], [99, 99, 99], [6, 6, 6]]);
    assert.deepEqual(await hoursIn(`${plain.id} * v`), [[-3323, -9999, 20], [-9999, -9999, -9999], [99, 99, 99], [6, 6, 6]]);
    const day = await look(device, { range: "day", on: "2026-05-05" });
    assert.deepEqual(day.value, [10, null, 20, null, null, 99, 6], "a gap in the line, and nothing from somebody's work on it");

    // Somebody finds out that 99 means the same. The hours are made again from the messages.
    const before = await sql("select id from reading_fill where device = $1", [device.id]);
    await call("PUT", `highlights/${device.highlight.id}`, { as: USER_MANAGER, body: { sources: [{ profile: device.profile, key: "v", noReading: [-9999, "99"] }] } });
    await until("they are made again", async () => {
      await counted(device);
      return (await sql("select id from reading_fill where device = $1", [device.id]))[0].id !== before[0].id;
    });
    assert.deepEqual(await hoursIn(device.reading), [[15, 10, 20], [null, null, null], [null, null, null], [6, 6, 6]]);
    assert.deepEqual(await hoursIn(`${plain.id} * v`), [[-3323, -9999, 20], [-9999, -9999, -9999], [99, 99, 99], [6, 6, 6]]);
    const half = await look(device, { range: "month", on: "2026-05-01" });
    assert.equal(half.whole.value, 10.5, "each hour counts the same");
  });

  test("the sensors of one device are told apart, and each has its own settings", async () => {
    const soil = await make("sensors", { name: named("Soil"), identity: `soil_${randomUUID().slice(0, 8)}`, sensorType: "digital", pins: [] }, USER_MANAGER);
    const device = await station({ timezone: "Asia/Kolkata", sources: [{ sensor: soil.id, key: "vwc", scale: -2, offset: 100 }] });
    const keys = [`${soil.identity}:0`, `${soil.identity}:1`];
    for (const key of keys) await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())", [device.id, soil.id, key]);
    await call("PUT", "devices/sensor-setting", { as: ROLE.MANAGER, body: { deviceId: device.id, key: keys[1], overrides: { vwc: { offset: 50 } } } });
    const at = Date.parse("2026-05-05T10:00:00Z");
    // Before the second one was there, the first had no number.
    await stored(device, [
      { at: at - DAY, content: { payload: { vwc: 5 } } },
      { at, content: { payload: { vwc_0: 10, vwc_1: 20 } } },
      { at: at + MINUTE, content: { payload: { vwc_0: 20, vwc_1: 30 } } },
    ]);
    await counted(device);
    const of = async (key) => {
      const month = await look({ ...device, reading: `${device.highlight.id} ${key} vwc` }, { range: "month", on: "2026-05-01" });
      return [3, 4].map((i) => [month.value[i], month.low[i], month.high[i]]);
    };
    // A scale below zero turns the lowest into the highest.
    assert.deepEqual(await of(keys[0]), [[90, 90, 90], [70, 60, 80]]);
    assert.deepEqual((await of(keys[1]))[1], [0, -10, 10]);
    await call("PUT", "devices/sensor-setting", { as: ROLE.MANAGER, body: { deviceId: device.id, key: keys[1], overrides: { vwc: { show: "hidden" } } } });
    assert.equal((await ask({ ...device, reading: `${device.highlight.id} ${keys[1]} vwc` }, { range: "week" })).status, 404);
  });

  test("a device that sends too much for a graph gets hours instead", async () => {
    const device = await station({ timezone: "UTC" });
    const start = Date.parse("2026-04-04T00:00:00Z");
    await stored(device, Array.from({ length: 8640 }, (_, i) => ({ at: start + i * 10_000, content: { payload: { v: i } } })));
    await counted(device);
    const day = await look(device, { range: "day", on: "2026-04-04" });
    assert.deepEqual([day.step, day.at.length, day.low[0], day.high[0], day.value[0]], ["hour", 24, 0, 359, 179.5]);
  });

  test("what no clock, no number and no database can take doesn't stop the others", async () => {
    const device = await station({ hours: 5.75 });
    const at = Date.parse("2026-05-05T10:00:00Z");
    await stored(device, [
      { at, content: "hello" },
      { at: at + 1, content: '{"payload":{"v":1,"\\u0000":2,"\\ud800":3,"__proto__":4,"constructor":5}}' },
      { at: at + 2, content: "[1,2]" },
      { at: at + 3, content: { payload: { v: "7", x: 1e308, y: "1e999", list: [1, 2], ["n".repeat(5000)]: 1, ok: true, none: null } } },
      { at: at + 4, content: { payload: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p${i}`, i])) } },
    ]);
    await counted(device);
    const week = await look(device, { range: "week", on: "2026-05-05" });
    assert.deepEqual([week.zone, week.whole], ["+05:45", { value: 4, low: 1, high: 7 }]);
    const [hour] = await hoursOf(device);
    assert.equal(new Date(hour.hour).toISOString(), "2026-05-05T09:15:00.000Z", "a full hour on the clock there");
    assert.equal(Object.keys(hour.values).length, 200);
  });

  test("a device that moves to a place with other hours, and messages that somebody removed", async () => {
    const device = await station({ timezone: "Asia/Dili" });
    const start = Date.parse("2026-02-01T00:00:00Z");
    await stored(device, Array.from({ length: 200 }, (_, i) => ({ at: start + i * HOUR, content: { payload: { v: 1 } } })));
    await counted(device);
    const [before] = await sql("select id from reading_fill where device = $1", [device.id]);
    const same = await make("sites", { name: named("Next door"), timezone: "Asia/Makassar" });
    await call("PUT", `devices/${device.id}`, { as: ADMIN, body: { site: same.id } });
    await counted(device);
    assert.equal((await sql("select id from reading_fill where device = $1", [device.id]))[0].id, before.id, "the hours are the same there");

    await sql("delete from device_streams where device = $1 and created_at < $2", [device.identity, new Date(start + 100 * HOUR)]);
    const far = await make("sites", { name: named("Far"), timezone: "Asia/Kolkata" });
    await call("PUT", `devices/${device.id}`, { as: ADMIN, body: { site: far.id } });
    await until("they are made again", async () => {
      await counted(device);
      return (await sql("select id from reading_fill where device = $1", [device.id]))[0].id !== before.id;
    });
    const hours = await hoursOf(device);
    // Where the old hours and the new ones don't fit together, one is left out rather than counted twice.
    assert.equal(sum(hours.map(({ readings }) => readings)), 199, "what is gone as a message is still counted");
    assert.equal(new Date(hours.at(-1).hour).getUTCMinutes(), 30);
  });
});

test("every message counts exactly once, whatever happens at the same time", async () => {
  const device = await station({ timezone: "Asia/Dili", show: "bar" });
  const now = Date.now();
  await stored(device, Array.from({ length: 9000 }, (_, i) => ({ at: now - 2 * DAY - i * MINUTE, content: { payload: { v: 1 } } })));
  const topic = `Hy/Post/Reading/${device.identity}`;
  let sending = true, sent = 0;
  const send = async () => {
    while (sending) {
      const id = randomUUID(), message = JSON.stringify({ __id: id, payload: { v: 1 } });
      // Some come twice.
      await Promise.all([deviceMessage(topic, message), ...(sent % 5 ? [] : [deviceMessage(topic, message)])]);
      sent++;
    }
  };
  // Four copies of Hyphen count, while three devices' worth of messages come in.
  const counting = Array.from({ length: 4 }, async () => {
    while (sending) await countHours();
  });
  const senders = [send(), send(), send()];
  await new Promise((r) => setTimeout(r, 4000));
  sending = false;
  await Promise.all([...senders, ...counting]);
  await until("all are stored", async () => (await sql("select count(*)::int as n from device_streams where device = $1", [device.identity]))[0].n >= 9000 + sent);
  await counted(device);
  const [{ n }] = await sql("select count(*)::int as n from device_streams where device = $1", [device.identity]);
  assert.equal(n, 9000 + sent);
  assert.ok(sent > 30, String(sent));
  const total = sum((await hoursOf(device)).map(({ readings }) => readings));
  assert.equal(total, n);
  const { whole, filling } = await look(device, { range: "month" });
  assert.deepEqual([whole.value, filling], [n, false]);
});

test("an event stays until it is counted", async () => {
  const device = await station();
  await counted(device);
  await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ payload: { v: 3 } }));
  const mine = () => sql("select place from event where device = $1 and kind = 'reading'", [device.id]);
  await until("it is there", async () => (await mine()).length);
  await sql("update event set created_at = now() - interval '40 days' where device = $1", [device.id]);
  const [{ place }] = await mine();
  await sql("update reading_fill set place = $1 where device is null", [String(BigInt(place) - 1n)]);
  await forgetOld();
  assert.equal((await mine()).length, 1);
  await counted(device);
  await forgetOld();
  assert.equal((await mine()).length, 0);
  assert.equal(sum((await hoursOf(device)).map(({ readings }) => readings)), 1);
});

test("what can't be asked, and who may", async () => {
  const device = await station({ timezone: "Asia/Dili" });
  const other = await station();
  const status = async (query, as = VISITOR) => (await call("GET", "devices/history", { as, query: { device: device.id, reading: device.reading, range: "week", ...query } })).status;
  assert.equal(await status({}), 200);
  assert.equal(await status({}, GUEST), 403);
  assert.equal((await call("GET", "devices/history", { query: { device: device.id } })).status, 401);
  for (const query of [{ device: "x" }, { range: "decade" }, { range: "" }, { on: "2026-02-31" }, { on: "yesterday" }, { on: "2999-01-01" }, { on: "1999-01-01" }, { reading: "x" }])
    assert.equal(await status(query), 400, JSON.stringify(query));
  for (const query of [{ device: randomUUID() }, { reading: other.reading }, { reading: `${randomUUID()} * v` }, { reading: `${device.highlight.id} * w` }, { reading: `${device.highlight.id} nobody v` }])
    assert.equal(await status(query), 404, JSON.stringify(query));
  const empty = await look(device, { range: "year" });
  assert.deepEqual([empty.whole, empty.before, empty.filling, empty.at.length > 330], [null, null, true, true]);

  const change = (body) => call("PUT", `highlights/${device.highlight.id}`, { as: USER_MANAGER, body });
  assert.equal((await change({ overTime: "most" })).status, 400);
  assert.equal((await change({ overTime: "total" })).json.overTime, "total");
  assert.equal((await change({ show: "number" })).json.overTime, "total", "another change leaves it");
});
