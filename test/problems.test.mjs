// What stops a device from doing its job: when it starts, when it ends and who hears about it.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { ROLE, call, createDevice, deviceMessage, make, session, sign, sql, stack, until } from "./support/api.mjs";

const { VISITOR, GUEST, MANAGER, USER_MANAGER } = ROLE;
const connection = { url: stack.redis };
const [problems, messages, checks] = ["device-problems", "process-device-stream", "device-problems-check"].map((name) => new Queue(name, { connection }));
const redis = await problems.client;
after(() => Promise.all([problems, messages, checks].map((queue) => queue.close())));

const LISTENING = "device-problems:listening";
const listening = (values) => redis.set(LISTENING, JSON.stringify({ at: Date.now(), since: Date.now() - 1e9, connected: true, ...values }));
const check = async () => {
  const res = await fetch(`${stack.control}/check-problems`, { method: "POST" });
  assert.equal(res.status, 200, await res.text());
};
/** As if this many minutes went by, with a check every minute. */
const pass = async (minutes) => {
  const back = (...columns) => columns.map((c) => `${c} = ${c} - $1::int * interval '1 minute'`).join(", ");
  await sql(`update device set ${back("last_touched")}`, [minutes]);
  await sql(`update device_problem set ${back("started_at", "noticed_at", "ended_at", "taken_at", "emailed_at")}`, [minutes]);
  for (const key of [LISTENING, ...(await redis.keys("problem-watch:*"))]) {
    const value = await redis.get(key);
    if (value) await redis.set(key, value.replace(/"since":(\d+)/g, (_, at) => `"since":${at - minutes * 60_000}`));
  }
};
const say = async (device, topic, content) => {
  await deviceMessage(topic, JSON.stringify({ device: device.identity, ...content }));
  await until("the message is read", async () => {
    const { waiting, active } = await messages.getJobCounts("waiting", "active");
    return !waiting && !active;
  });
};
const beat = (device, content = {}) => say(device, "Hy/Post/Heartbeat", content);
const battery = (device, bat, more = {}) => beat(device, { pow: { bat, v_cel: 3.7, solar_v: 1.2, ...more } });
const signal = (device, sig_q) => beat(device, { cell: { sig_q } });
const send = (device, payload, more = {}, topic = `Hy/Post/Reading/${device.identity}`) => say(device, topic, { payload, ...more });
const rows = (device, open = true) =>
  sql(`select * from device_problem where device = $1 ${open ? "and ended_at is null" : ""} order by started_at, sensor`, [device.id]);
const kinds = async (device) => (await rows(device)).map(({ kind, sensor }) => (sensor ? `${kind} ${sensor}` : kind));
const online = async (values) => {
  const device = await createDevice(values);
  await beat(device);
  return device;
};
/** A device that has nothing to do with it, and works. */
const working = () => sql(`update device set last_touched = now() where last_touched is not null and name = 'Working'`);
const emails = async () => {
  const jobs = (await problems.getJobs(["waiting"])).filter(({ name }) => name === "email").reverse();
  for (const job of jobs) await job.remove();
  return jobs.map(({ data }) => data);
};
const profileOf = (values) => make("deviceprofiles", { name: `P ${randomUUID()}`, ...values }, USER_MANAGER);

beforeEach(async () => {
  await sql(`delete from device_problem`);
  await sql(`update device set last_touched = null`);
  await redis.del("problem-emails");
  await listening();
  await emails();
  await online({ name: "Working" });
});

describe("offline", () => {
  test("starts when a device is silent for longer than its profile allows, and ends when it speaks", async () => {
    const slow = await profileOf({ offline: 60 });
    const [one, patient] = [await online(), await online({ profile: slow.id })];
    const never = await createDevice();
    await pass(14);
    await working();
    await check();
    assert.deepEqual(await kinds(one), []);
    await pass(2);
    await working();
    await check();
    const [row] = await rows(one);
    assert.equal(row.kind, "offline");
    assert.ok(Math.abs(Date.now() - 16 * 60_000 - new Date(row.started_at)) < 5000, "since it was last heard");
    assert.deepEqual([await kinds(patient), await kinds(never)], [[], []]);
    await pass(45);
    await working();
    await check();
    assert.deepEqual(await kinds(patient), ["offline"]);
    await beat(one);
    assert.deepEqual(await kinds(one), []);
    assert.equal((await rows(one, false)).length, 1);
    assert.ok((await rows(one, false))[0].ended_at);
  });

  test("says what the battery was", async () => {
    const device = await online();
    await battery(device, 11);
    await pass(20);
    await check();
    assert.equal((await rows(device)).find(({ kind }) => kind === "offline").detail.battery, 11);
  });

  test("a restart, or several copies of Hyphen, never open it twice", async () => {
    const device = await online();
    await pass(20);
    await Promise.all([check(), check(), check()]);
    for (const key of await redis.keys("problem-watch:*")) await redis.del(key);
    await listening();
    await Promise.all([check(), check()]);
    assert.equal((await rows(device, false)).length, 1);
  });

  test("after Hyphen itself was down, devices first get their normal time", async () => {
    const device = await online();
    await pass(180);
    await listening({ at: Date.now() - 180 * 60_000 });
    await check();
    assert.deepEqual(await kinds(device), []);
    await pass(14);
    await check();
    assert.deepEqual(await kinds(device), []);
    await pass(2);
    await check();
    assert.deepEqual(await kinds(device), ["offline"]);
    // The same when only the line to the broker was gone.
    await beat(device);
    await pass(30);
    await listening({ connected: false });
    await check();
    assert.deepEqual(await kinds(device), []);
  });

  test("the check mends what it missed", async () => {
    const device = await online();
    await pass(20);
    await check();
    await sql(`update device set last_touched = now() where id = $1`, [device.id]);
    await check();
    assert.deepEqual(await kinds(device), []);
  });
});

describe("battery low", () => {
  test("starts at the second low heartbeat in a row, and ends at 35%", async () => {
    const device = await online();
    await battery(device, 24);
    assert.deepEqual(await kinds(device), []);
    await battery(device, 41);
    await battery(device, 29);
    assert.deepEqual(await kinds(device), []);
    await beat(device); // says nothing about it
    await battery(device, 24);
    const [row] = await rows(device);
    assert.equal(row.kind, "battery");
    assert.deepEqual([row.detail.value, row.detail.below, row.detail.solar], [24, 30, 1.2]);
    await battery(device, 34);
    assert.deepEqual(await kinds(device), ["battery"], "31 to 34 doesn't end it");
    await battery(device, 35);
    assert.deepEqual(await kinds(device), []);
  });

  test("no battery is not an empty battery", async () => {
    const device = await online();
    for (let i = 0; i < 3; i++) await battery(device, 0, { v_cel: 0.4 });
    for (const bat of [null, "?"]) for (let i = 0; i < 2; i++) await battery(device, bat);
    assert.deepEqual(await kinds(device), []);
    for (let i = 0; i < 2; i++) await battery(device, 0, { v_cel: 3.1 });
    assert.deepEqual(await kinds(device), ["battery"]);
  });
});

describe("no reading from a sensor", () => {
  const setUp = async (values = {}) => {
    const [water, rain] = [await make("sensors", { name: "Ultrasonic", identity: `u${randomUUID().slice(0, 8)}` }), await make("sensors", { name: "Rain gauge", identity: `r${randomUUID().slice(0, 8)}` })];
    const profile = await profileOf(values);
    const highlight = (name, sources) => make("highlights", { name: `${name} ${randomUUID().slice(0, 8)}`, sources }, USER_MANAGER);
    const level = await highlight("Level", [{ sensor: water.id, key: "dist", noReading: [-9999] }]);
    await highlight("Rain", [{ sensor: rain.id, key: "pre", label: "Rainfall", noReading: ["none"] }]);
    await highlight("Air", [{ profile: profile.id, key: "air.t", noReading: [-9999] }]);
    const device = await online({ profile: profile.id });
    const has = (sensor, key) => sql(`insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.id, sensor.id, key]);
    await has(water, "ultra:0");
    await has(water, "ultra:1");
    await has(rain, "rain");
    return { device, level };
  };
  const times = async (n, work) => {
    for (let i = 0; i < n; i++) await work();
  };

  test("starts at the third empty one in a row, and ends at the first real one", async () => {
    const { device } = await setUp();
    const empty = () => send(device, { dist_0: 4, dist_1: -9999, other: -9999 });
    await times(2, empty);
    await send(device, { dist_1: 3 });
    await times(2, empty);
    assert.deepEqual(await kinds(device), []);
    await send(device, { pre: 1 }); // each sensor in a message of its own
    await empty();
    const [row, ...rest] = await rows(device);
    assert.deepEqual([row.kind, row.sensor, rest.length], ["no_reading", "ultra:1", 0]);
    assert.equal(row.detail.name, "Ultrasonic");
    assert.match(row.detail.readings.join(), /^Level /);
    await send(device, { dist_0: 4 });
    assert.deepEqual(await kinds(device), ["no_reading ultra:1"]);
    await send(device, { dist_1: 0 });
    assert.deepEqual(await kinds(device), []);
  });

  test("empty is what the highlights say, or nothing at all, for each sensor by itself", async () => {
    const { device } = await setUp();
    await times(3, () => send(device, { dist_0: null, dist_1: 1, pre: "none", air: { t: -9999 } }));
    assert.deepEqual((await kinds(device)).sort(), ["no_reading * air.t", "no_reading rain", "no_reading ultra:0"]);
    assert.deepEqual((await rows(device)).find(({ sensor }) => sensor === "rain").detail.readings, ["Rainfall"]);
    await send(device, { dist_0: 1, air: { t: 20 } });
    assert.deepEqual(await kinds(device), ["no_reading rain"]);
  });

  test("a repair, an old reading or an answer to a command says nothing", async () => {
    const { device } = await setUp();
    await times(3, () => send(device, { pre: "none" }, {}, `Hy/Post/Maintain/${device.identity}`));
    await times(3, () => send(device, { pre: "none" }, { stale: true }));
    await times(3, () => send(device, { pre: "none" }, {}, `Hy/Post/Function/Result/${device.identity}/x/1`));
    assert.deepEqual(await kinds(device), []);
  });

  test("ends when nobody looks at the sensor any more", async () => {
    const { device, level } = await setUp();
    await times(3, () => send(device, { dist_0: -9999, pre: "none" }));
    assert.deepEqual(await kinds(device), ["no_reading rain", "no_reading ultra:0"]);
    const hide = await call("PUT", "devices/sensor-setting", { as: MANAGER, body: { deviceId: device.id, key: "rain", overrides: { pre: { show: "hidden" } } } });
    assert.equal(hide.status, 200, hide.text);
    await send(device, { dist_0: -9999, pre: "none" });
    assert.deepEqual(await kinds(device), ["no_reading ultra:0"]);
    await call("DELETE", `highlights/${level.id}`, { as: USER_MANAGER });
    await send(device, { dist_0: -9999 });
    assert.deepEqual(await kinds(device), []);
  });

  test("the profile says how many", async () => {
    const { device } = await setUp({ problems: { no_reading: { times: 1 } } });
    await send(device, { pre: "none" });
    assert.deepEqual(await kinds(device), ["no_reading rain"]);
  });
});

describe("weak signal", () => {
  test("starts after an hour below 10, and ends after an hour above", async () => {
    const device = await online();
    await signal(device, 7);
    await pass(45);
    await signal(device, 12);
    await signal(device, 7);
    await pass(45);
    await signal(device, 8);
    assert.deepEqual(await kinds(device), [], "it was better in between");
    await pass(15);
    await signal(device, 99);
    assert.deepEqual(await kinds(device), [], "99 is unknown");
    await signal(device, 6);
    const [row] = await rows(device);
    assert.deepEqual([row.kind, row.detail.value, row.detail.below], ["signal", 6, 10]);
    assert.ok(Date.now() - new Date(row.started_at) > 59 * 60_000, "since it was weak");
    await signal(device, 15);
    await pass(30);
    await signal(device, 99);
    await signal(device, 15);
    assert.deepEqual(await kinds(device), ["signal"]);
    await pass(30);
    await signal(device, 10);
    assert.deepEqual(await kinds(device), []);
  });
});

describe("update rolled back", () => {
  const answer = (device, content) => say(device, `Hy/Config/OTA/ack/${device.identity}`, content);
  const rolledBack = { status: "failed", code: 500, error: "Rolled back", build: "b-2" };

  test("starts when the device says so, and ends at the next update that works", async () => {
    const device = await online();
    await beat(device, { sys: { v: "1.0.9" } });
    await answer(device, { status: "failed", code: 404, error: "Download failed", build: "b-1" });
    assert.deepEqual(await kinds(device), [], "that update never ran");
    await answer(device, rolledBack);
    const [row] = await rows(device);
    assert.deepEqual([row.kind, row.detail.build, row.detail.running], ["rolled_back", "b-2", "1.0.9"]);
    await beat(device);
    assert.deepEqual(await kinds(device), ["rolled_back"]);
    await answer(device, { status: "complete", build: "b-3" });
    assert.deepEqual(await kinds(device), []);
  });

  test("Command Center still gets every answer", async () => {
    const device = await online();
    const queue = new Queue("ota-ack-queue", { connection });
    const before = await queue.getWaitingCount();
    await answer(device, rolledBack);
    assert.equal(await queue.getWaitingCount(), before + 1);
    await queue.close();
  });

  test("a manager can close it, and nothing else", async () => {
    const device = await online();
    await answer(device, rolledBack);
    for (let i = 0; i < 2; i++) await battery(device, 9);
    const [back, low] = ["rolled_back", "battery"].map((kind) => rows(device).then((all) => all.find((p) => p.kind === kind)));
    const close = async (problem, as) => (await call("POST", `problems/${(await problem).id}/close`, { as })).status;
    assert.equal(await close(back, VISITOR), 403);
    assert.equal(await close(low, MANAGER), 400);
    assert.equal(await close(back, MANAGER), 200);
    assert.deepEqual(await kinds(device), ["battery"]);
  });
});

describe("the limits of a profile", () => {
  test("another limit, and another place for the value", async () => {
    const profile = await profileOf({ problems: { battery: { below: 11.8, until: 12.2, key: "volts", unit: "V" }, signal: { below: -100, minutes: 30, key: "radio.rssi", unit: "dBm" } } });
    assert.equal(profile.problems.battery.below, 11.8);
    const device = await online({ profile: profile.id });
    for (let i = 0; i < 2; i++) await battery(device, 3); // not where this profile looks
    for (let i = 0; i < 2; i++) await send(device, { volts: 11.5, radio: { rssi: -110 } });
    await pass(31);
    await send(device, { volts: 11.9, radio: { rssi: -108 } });
    const found = await rows(device);
    assert.deepEqual(found.map(({ kind, detail }) => [kind, detail.value, detail.unit]).sort(), [["battery", 11.9, "V"], ["signal", -108, "dBm"]]);
    await send(device, { volts: 12.2 });
    assert.deepEqual(await kinds(device), ["signal"]);
  });

  test("a problem that is switched off doesn't start, and ends when it was open", async () => {
    const profile = await profileOf();
    const [device, silent] = [await online({ profile: profile.id }), await online({ profile: profile.id })];
    for (let i = 0; i < 2; i++) await battery(device, 9);
    await pass(20);
    await battery(device, 9);
    await working();
    await check();
    assert.deepEqual([await kinds(device), await kinds(silent)], [["battery"], ["offline"]]);
    const off = { on: false };
    const saved = await call("PUT", `deviceprofiles/${profile.id}`, { as: USER_MANAGER, body: { problems: { battery: off, offline: off } } });
    assert.equal(saved.status, 200, saved.text);
    await check();
    assert.deepEqual([await kinds(device), await kinds(silent)], [[], []]);
    for (let i = 0; i < 2; i++) await battery(device, 9);
    await check();
    assert.deepEqual([await kinds(device), await kinds(silent)], [[], []]);
  });

  test("only limits that make sense are saved", async () => {
    const { id } = await profileOf();
    const save = async (problems) => (await call("PUT", `deviceprofiles/${id}`, { as: USER_MANAGER, body: { problems } })).status;
    for (const wrong of [
      null, [], "x", { waiting: {} }, { battery: { below: "30" } }, { battery: { below: 40, until: 30 } }, { battery: { until: 20 } },
      { battery: { on: "no" } }, { battery: { times: 3 } }, { battery: { key: "" } }, { battery: { unit: "x".repeat(11) } }, { signal: { minutes: 0 } },
      { signal: { minutes: 1.5 } }, { no_reading: { times: 0 } }, { no_reading: { times: 101 } }, { offline: { below: 3 } },
    ]) assert.equal(await save(wrong), 400, JSON.stringify(wrong));
    for (const right of [{}, { offline: { on: false } }, { battery: { below: 20 } }, { signal: { below: 5, minutes: 30 }, no_reading: { times: 5 }, rolled_back: { on: true } }])
      assert.equal(await save(right), 200, JSON.stringify(right));
  });
});

describe("one that comes back", () => {
  test("within the hour it is the same problem again, later it is a new one", async () => {
    const device = await online();
    const fail = async () => {
      for (let i = 0; i < 2; i++) await battery(device, 20);
    };
    await fail();
    const [{ id }] = await rows(device);
    await call("POST", `problems/${id}/take`, { as: MANAGER });
    await battery(device, 50);
    await pass(50);
    await fail();
    const [again] = await rows(device, false);
    assert.deepEqual([again.id, again.ended_at, again.detail.again], [id, null, 1]);
    assert.ok(again.taken_at, "still with the same person");
    await battery(device, 50);
    await pass(61);
    await fail();
    const all = await rows(device, false);
    assert.equal(all.length, 2);
    assert.ok(all[0].ended_at && !all[1].ended_at && !all[1].taken_at);
  });
});

describe("emails", () => {
  const places = async () => {
    const [river, farm] = [await make("sites", { name: "River", timezone: "Asia/Dili" }), await make("sites", { name: "Farm", timezone: "UTC" })];
    return { river, farm };
  };

  test("four devices that fail together at a site make one email", async () => {
    const { river, farm } = await places();
    const four = [];
    for (let i = 0; i < 4; i++) {
      four.push(await online({ name: `R${i}`, site: river.id }));
      await pass(2);
    }
    const other = await online({ name: "F", site: farm.id });
    for (let i = 0; i < 40; i++) {
      await pass(1);
      await working();
      await sql(`update device set last_touched = now() where id = $1`, [other.id]);
      await check();
    }
    const sent = await emails();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].problems.map(({ device }) => device.name).sort(), ["R0", "R1", "R2", "R3"]);
    const [one] = sent[0].problems;
    assert.deepEqual([one.kind, one.site.name, one.site.timezone, sent[0].together], ["offline", "River", "Asia/Dili", null]);
    assert.ok(one.startedAt && one.id && one.device.id);
    assert.equal(four.length, 4);
  });

  test("a device that comes and goes all day makes one", async () => {
    const device = await online();
    let sent = 0;
    for (let i = 0; i < 20; i++) {
      await pass(30);
      await working();
      await check();
      await pass(11);
      await working();
      await check();
      sent += (await emails()).length;
      await beat(device);
    }
    assert.equal(sent, 1);
  });

  test("nothing when it recovers or someone takes it within ten minutes", async () => {
    const [back, taken] = [await online(), await online()];
    await pass(16);
    await working();
    await check();
    const [{ id }] = await rows(taken);
    assert.equal((await call("POST", `problems/${id}/take`, { as: MANAGER })).status, 200);
    await pass(8);
    await beat(back);
    await pass(5);
    await working();
    await check();
    assert.deepEqual(await emails(), []);
    await call("POST", `problems/${id}/release`, { as: MANAGER });
    await check();
    assert.equal((await emails()).length, 1, "nobody is on it any more, so managers hear about it");
  });

  test("the same problem again on the next day", async () => {
    const device = await online();
    const fail = async () => {
      await pass(16);
      await working();
      await check();
      await pass(11);
      await working();
      await check();
      const { length } = await emails();
      await beat(device);
      return length;
    };
    assert.equal(await fail(), 1);
    await pass(120);
    await beat(device);
    assert.equal(await fail(), 0);
    await pass(23 * 60);
    await beat(device);
    assert.equal(await fail(), 1);
  });

  test("when the whole fleet goes silent, one email says so", async () => {
    const slow = await profileOf({ offline: 40 });
    await sql(`update device set last_touched = null`);
    const fleet = [];
    for (const values of [{}, {}, { profile: slow.id }, { profile: slow.id }]) {
      fleet.push(await online(values));
      await pass(1);
    }
    for (let i = 0; i < 90; i++) {
      await pass(1);
      await check();
    }
    const sent = await emails();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].problems.length, 4);
    assert.ok(sent[0].together.since);
    assert.equal(sent[0].together.connected, true);
    assert.equal(fleet.length, 4);
  });

  test("a device that everyone waited for speaks, so it wasn't the broker", async () => {
    const slow = await profileOf({ offline: 60 });
    await sql(`update device set last_touched = null`);
    const [, , patient] = [await online(), await online(), await online({ profile: slow.id })];
    await pass(16);
    await check();
    await pass(12);
    await check();
    assert.deepEqual(await emails(), [], "one of three is still in time, and nobody was heard since");
    await beat(patient);
    await check();
    const [sent] = await emails();
    assert.deepEqual([sent.problems.length, sent.together], [2, null]);
  });

  test("what existed on the day of the update is listed, not emailed", async () => {
    const installed = `(select done_at from schema_migration where name = '2026-12 device problems')`;
    const [old, recent, low, fresh] = [await online(), await online(), await online(), await online()];
    await sql(`update device set created_at = ${installed} - interval '9 days' where id = any($1)`, [[old.id, recent.id, low.id]]);
    for (let i = 0; i < 2; i++) for (const device of [low, fresh]) await battery(device, 9);
    await sql(`update device set last_touched = ${installed} - interval '3 days' where id = $1`, [old.id]);
    await sql(`update device set last_touched = ${installed} - interval '1 minute' where id = $1`, [recent.id]);
    await sql(`update schema_migration set done_at = done_at - interval '1 hour'`);
    await sql(`update device set last_touched = last_touched - interval '1 hour' where id = any($1)`, [[old.id, recent.id]]);
    const quiet = async (device) => (await rows(device)).map(({ kind, quiet }) => `${kind} ${quiet}`).join();
    await check();
    await pass(11);
    await working();
    await check();
    assert.deepEqual([await quiet(old), await quiet(recent), await quiet(low), await quiet(fresh)], ["offline true", "offline false", "battery true", "battery false"]);
    const [sent] = await emails();
    assert.deepEqual(sent.problems.map(({ device }) => device.id).sort(), [recent.id, fresh.id].sort());
  });

  test("a kind that isn't emailed doesn't hurry the others, and isn't caught up on later", async () => {
    const [weak, silent] = [await online(), await online()];
    await signal(weak, 3);
    await pass(61);
    await signal(weak, 3);
    await pass(9);
    await working();
    await check();
    assert.deepEqual(await kinds(silent), ["offline"]);
    await pass(5);
    await working();
    await check();
    assert.deepEqual(await emails(), [], "offline for only five minutes");
    await redis.set("problem-emails", JSON.stringify({ offline: false, signal: true }));
    await pass(6);
    await signal(weak, 3);
    await check();
    assert.deepEqual(await emails(), []);
  });
});

describe("the list", () => {
  const list = async (as = VISITOR, query) => call("GET", "problems/recent", { as, query });

  test("open ones and those that ended in the last day, for everyone who may see devices", async () => {
    const [device, other] = [await online(), await online()];
    for (let i = 0; i < 2; i++) for (const one of [device, other]) await battery(one, 9);
    await battery(device, 60);
    await pass(23 * 60);
    assert.deepEqual((await list()).json.map((p) => [p.device, !!p.endedAt]).sort(), [[device.id, true], [other.id, false]].sort());
    assert.deepEqual((await list(VISITOR, { device: device.id })).json.map((p) => p.device), [device.id]);
    assert.equal((await list(VISITOR, { device: "x" })).status, 400);
    await pass(120);
    assert.deepEqual((await list()).json.map((p) => p.device), [other.id]);
    assert.equal((await list(GUEST)).status, 403);
    const [one] = (await list()).json;
    assert.deepEqual(Object.keys(one).sort(), ["detail", "device", "endedAt", "id", "kind", "sensor", "startedAt", "takenAt", "takenBy", "takenName"]);
    await call("DELETE", `devices/${other.id}`, { as: MANAGER });
    assert.deepEqual((await list()).json, [], "it goes with the device");
  });

  test("one person takes it, and it can be handed back", async () => {
    const device = await online();
    for (let i = 0; i < 2; i++) await battery(device, 9);
    const [{ id }] = await rows(device);
    const uid = randomUUID();
    const moe = sign({ uid, user: { uid, name: "Moe", role: MANAGER } });
    const act = (what, as) => call("POST", `problems/${id}/${what}`, { as });
    assert.equal((await act("take", VISITOR)).status, 403);
    const taken = await act("take", moe);
    assert.deepEqual([taken.json.takenBy, taken.json.takenName], [uid, "Moe"]);
    assert.equal((await act("take", moe)).status, 200);
    const other = await act("take", session(USER_MANAGER));
    assert.deepEqual([other.status, other.json.message], [409, "Moe is already on it"]);
    assert.equal((await act("release", VISITOR)).status, 403);
    assert.deepEqual([(await act("release", moe)).json.takenBy, (await act("take", USER_MANAGER)).status], [null, 200]);
    await battery(device, 60);
    assert.equal((await act("take", moe)).status, 409);
    assert.equal((await call("POST", `problems/${randomUUID()}/take`, { as: moe })).status, 404);
    assert.equal((await call("POST", `problems/x/take`, { as: moe })).status, 404);
  });

  test("Command Center hears about every change", async () => {
    await problems.drain();
    const device = await online();
    for (let i = 0; i < 2; i++) await battery(device, 9);
    const [{ id }] = await rows(device);
    await call("POST", `problems/${id}/take`, { as: MANAGER });
    await battery(device, 60);
    const told = (await problems.getJobs(["waiting"])).filter(({ name }) => name === "changed").map(({ data }) => data);
    assert.deepEqual(told.reverse().map((p) => [p.id, p.device, !!p.takenAt, !!p.endedAt]), [[id, device.id, false, false], [id, device.id, true, false], [id, device.id, true, true]]);
  });
});

test("the check runs every minute, once for all copies of Hyphen", async () => {
  await Promise.all([1, 2, 3].map(() => fetch(`${stack.control}/start-problem-check`, { method: "POST" })));
  const plans = await checks.getJobSchedulers();
  assert.deepEqual(plans.map(({ every }) => Number(every)), [60_000]);
  await checks.removeJobScheduler(plans[0].key);
});

test("the number of devices online uses the time of each profile", async () => {
  await sql(`update device set last_touched = null`);
  const slow = await profileOf({ offline: 120 });
  await online({ profile: slow.id });
  await online();
  await pass(30);
  await online();
  const { onlineDevices, offlineDevices } = (await call("GET", "devices/statistics", { as: VISITOR })).json;
  assert.deepEqual([onlineDevices, offlineDevices], [2, 1]);
});
