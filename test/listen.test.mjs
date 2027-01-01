// A program that listens hears of everything, also of what happened while it was away.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { ROLE, call, countHours, createDevice, deviceMessage, forgetOld, make, onlineDevice, reading, sql, stack, until } from "./support/api.mjs";
import { app, get, read } from "./support/apps.mjs";
import { secondCopy } from "./support/second.mjs";

const { ADMIN } = ROLE;
const queue = new Queue("device-problems", { connection: { url: stack.redis } });
const redis = await queue.client;
after(() => queue.close());

const named = (name) => `${name} ${randomUUID().slice(0, 8)}`;
const siteOf = () => make("sites", { name: named("River"), timezone: "America/Bogota" });
const ALL = ["reading", "heartbeat", "online", "offline", "problem"];

/** One run of a program: it says each time how far it is done. */
const program = (as, name, filter = {}, by = randomUUID()) => {
  let done;
  const ask = (more = {}, api = stack.api) =>
    fetch(`${api}apps/v1/listeners/${name}`, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: { authentication: `Bearer ${as}`, "content-type": "application/json" },
      body: JSON.stringify({ by, done, kinds: ALL, wait: 0, ...filter, ...more }),
    }).then(async (res) => ({ status: res.status, ...(await res.json()) }));
  const next = async (more, api) => {
    const answer = await ask(more, api);
    assert.equal(answer.status, 200, answer.message);
    done = answer.place;
    return answer;
  };
  return { ask, next, finished: (place) => (done = place), events: async (more) => (await next(more)).events };
};
const listening = async (as, filter, name = named("l").replace(" ", "-")) => {
  const one = program(as, name, filter);
  assert.deepEqual(await one.events(), [], "a new one starts from now on");
  return { ...one, name };
};
/** Hyphen keeps an event until its hour is counted, and another test may have begun with that. */
const forget = (device) =>
  until("its events are counted and gone", async () => {
    await countHours();
    await forgetOld();
    return !(await sql("select 1 from event where device = $1 and kind = 'reading' and created_at < now() - interval '30 days'", [device.id])).length;
  });
const check = async () => {
  const res = await fetch(`${stack.control}/check-problems`, { method: "POST" });
  assert.equal(res.status, 200, await res.text());
};

test("it hears what happens from then on, in order, until it is done with it", async () => {
  const site = await siteOf();
  const device = await onlineDevice({ name: named("Bridge"), site: site.id });
  const as = app();
  const mine = await listening(as, { site: site.id });
  await reading(device.identity, { payload: { l: 1 } });
  await deviceMessage("Hy/Post/Heartbeat", JSON.stringify({ device: device.identity, pow: { bat: 80 } }));
  await until("the heartbeat is stored", async () => (await sql("select 1 from event where device = $1 and kind = 'heartbeat'", [device.id])).length > 1);
  await deviceMessage(`Hy/Post/Function/x/${device.identity}`, JSON.stringify({ device: device.identity }));
  await reading(device.identity, { payload: { l: 2 }, stale: true, date: "2026-01-31T12:00:00Z" });
  await reading(device.identity, { payload: { l: 3 } }, `Hy/Post/Maintain/${device.identity}`);

  const first = await mine.ask();
  assert.deepEqual(first.events.map(({ kind, data }) => [kind, data.content.payload?.l ?? null, data.late, data.maintenance]), [
    ["reading", 1, false, false], ["heartbeat", null, false, false], ["reading", 2, true, false], ["reading", 3, false, true],
  ]);
  const { items } = await read(`devices/${device.identity}/readings`, { order: "oldest" }, as);
  assert.deepEqual(first.events.filter(({ kind }) => kind === "reading").map(({ data }) => data), items, "the same as when it reads them");
  assert.equal(new Set(first.events.map(({ id }) => id)).size, 4);
  assert.deepEqual((await mine.next()).events, first.events, "it wasn't done with them, so they come again");
  assert.deepEqual(await mine.events(), []);

  await reading(device.identity, { payload: { l: 4 } });
  await reading(device.identity, { payload: { l: 5 } });
  const [four] = (await mine.next({ limit: 1 })).events;
  assert.equal(four.data.content.payload.l, 4);
  const again = program(as, mine.name, { site: site.id });
  assert.deepEqual((await again.next()).events.map(({ data }) => data.content.payload.l), [4, 5], "another run goes on after the last one that was done");
  assert.deepEqual((await again.next({ done: four.id })).events.map(({ data }) => data.content.payload.l), [5], "the id of an event is a place too");
});

test("it hears only of what it asked for, and only of its sites", async () => {
  const [here, there] = [await siteOf(), await siteOf()];
  const profile = await make("deviceprofiles", { name: named("Logger") });
  const highlight = await make("highlights", { name: named("Level"), unit: "m", decimals: 2, show: "line", sources: [{ profile: profile.id, key: "l" }] });
  const [a, b, c] = [await onlineDevice({ site: here.id, profile: profile.id }), await onlineDevice({ site: here.id }), await onlineDevice({ site: there.id, profile: profile.id })];
  const [everything, bound] = [app(), app({ sites: [here.id] })];
  const wanted = {
    [`${a.id} ${b.id}`]: [[everything, { site: here.name.toUpperCase() }], [bound, {}], [bound, { site: here.id }]],
    [a.id]: [[everything, { device: a.identity }], [bound, { profile: profile.name }], [bound, { highlight: highlight.name }]],
    [`${a.id} ${c.id}`]: [[everything, { profile: profile.id }], [everything, { highlight: highlight.id }]],
  };
  const asked = [];
  for (const [devices, ways] of Object.entries(wanted)) for (const [as, filter] of ways) asked.push([devices.split(" "), filter, await listening(as, { kinds: ["reading"], ...filter })]);
  const other = await listening(everything, { site: here.id, kinds: ["problem"] });
  for (const { identity } of [a, b, c]) await reading(identity, { payload: { l: 1, other: 2 } });
  await reading(a.identity, { payload: { other: 3 } });
  for (const [devices, filter, one] of asked) {
    const events = await one.events();
    const own = events.filter(({ data }) => [a.id, b.id, c.id].includes(data.device.id));
    assert.deepEqual([...new Set(own.map(({ data }) => data.device.id))], devices, JSON.stringify(filter));
    if (!filter.highlight) continue;
    assert.equal(own.length, devices.length, "not the message without a value of it");
    assert.deepEqual(own[0].data.values.map(({ highlight: id, value }) => [id, value]), [[highlight.id, 1]]);
  }
  assert.deepEqual(await other.events(), []);
});

test("a mistake gets a sentence, and starts no listener", async () => {
  const as = app();
  const site = await siteOf();
  for (const [more, words] of [
    [{ kinds: ["readings"] }, /"kinds" has at least one of reading/], [{ kinds: [] }, /"kinds"/], [{ kinds: "reading" }, /"kinds"/], [{ by: "x" }, /"by"/],
    [{ done: "abc" }, /"done"/], [{ done: 5 }, /"done"/], [{ done: null }, /"done"/], [{ limit: 501 }, /"limit"/], [{ wait: 26 }, /"wait"/], [{ wait: -1 }, /"wait"/], [{ sites: [] }, /"sites"/], [{ site: 5 }, /"site"/], [{ highlight: 5 }, /"highlight"/],
  ]) {
    const { status, message } = await program(as, "typo").ask(more);
    assert.equal(status, 400, JSON.stringify(more));
    assert.match(message, words);
  }
  for (const more of [{ site: "Nowhere" }, { device: "nobody" }, { profile: "none" }, { highlight: "none" }]) assert.equal((await program(as, "typo").ask(more)).status, 404, JSON.stringify(more));
  assert.equal((await program(app({ sites: [randomUUID()] }), "typo").ask({ site: site.id })).status, 404);
  assert.equal((await program(as, "a%20b").ask()).status, 400);
  assert.equal((await program(as, "a".repeat(61)).ask()).status, 400);
  assert.deepEqual(await read("listeners", {}, as), []);
});

test("an answer waits until something happens, and not longer than it was asked to", async () => {
  const device = await onlineDevice();
  const mine = await listening(app(), { device: device.identity });
  const [other, ms] = [await onlineDevice(), Date.now()];
  const waiting = mine.next({ wait: 20 });
  await reading(other.identity, { n: 0 });
  await new Promise((r) => setTimeout(r, 900));
  await reading(device.identity, { n: 1 });
  const at = Date.now();
  assert.deepEqual((await waiting).events.map(({ data }) => data.content.n), [1]);
  assert.ok(Date.now() - at < 1500 && at - ms > 900, `${Date.now() - at} ms`);
  const start = Date.now();
  assert.deepEqual(await mine.events({ wait: 1 }), []);
  assert.ok(Date.now() - start >= 990 && Date.now() - start < 3000);
  // The program hangs up, and nobody tells Hyphen. What it answers then went to nobody.
  const left = mine.ask({ wait: 5 });
  await reading(device.identity, { n: 2 });
  await left;
  assert.deepEqual((await mine.events()).map(({ data }) => data.content.n), [2]);
});

test("one name is for one program at a time", async () => {
  const device = await onlineDevice();
  const as = app();
  const first = await listening(as, { device: device.identity });
  const second = program(as, first.name, { device: device.identity });
  const waiting = first.ask({ wait: 3 });
  await second.next();
  const { status, message } = await waiting;
  assert.equal(status, 410);
  assert.match(message, /Another program listens as/);
  assert.equal((await first.ask()).status, 410);
  await reading(device.identity, { n: 1 });
  assert.equal((await second.events()).length, 1);
  assert.deepEqual(await (await listening(app(), { device: device.identity }, first.name)).events(), [], "another app has names of its own");
  // As when somebody puts back a backup from before this run started.
  await sql(`update event_listener set heard_at = now() - interval '5 minutes' where name = $1`, [first.name]);
  assert.equal((await first.ask()).status, 200);
});

test("it can't be done with what it never got", async () => {
  const device = await onlineDevice();
  const mine = await listening(app(), { device: device.identity });
  await reading(device.identity, { n: 1 });
  assert.equal((await mine.ask({ done: "999999999999" })).events.length, 1);
  assert.equal((await mine.next({ done: "0" })).events.length, 1, "and it never goes back");
  assert.equal((await mine.next({ limit: 0 })).events.length, 0);
  assert.equal((await mine.ask({ done: undefined })).events.length, 0, "it said that it is done, without wanting more");
});

const passed = async (device, minutes) => sql(`update device set last_touched = now() - $2::int * interval '1 minute' where id = $1`, [device.id, minutes]);
test("a device that goes silent, and one that comes back", async () => {
  await redis.set("device-problems:listening", JSON.stringify({ at: Date.now(), since: Date.now() - 1e9, connected: true }));
  // Its profile doesn't call silence a problem, and that changes nothing here.
  const profile = await make("deviceprofiles", { name: named("Quiet"), offline: 60, problems: { offline: { on: false } } });
  const site = await siteOf();
  const [usual, patient, never] = [await onlineDevice({ site: site.id }), await onlineDevice({ site: site.id, profile: profile.id }), await createDevice({ site: site.id })];
  await check();
  const mine = await listening(app(), { site: site.id, kinds: ["online", "offline", "problem"] });
  const turns = async () => (await mine.events()).map(({ kind, data }) => [kind, data.id === never.id ? "never" : data.id === usual.id ? "usual" : data.id === patient.id ? "patient" : data.kind]);
  await passed(usual, 14);
  await check();
  assert.deepEqual(await turns(), []);
  await passed(usual, 20);
  await passed(patient, 20);
  await check();
  const [{ last_touched }] = await sql("select last_touched from device where id = $1", [usual.id]);
  const { events } = await mine.ask();
  const offline = events.find(({ kind }) => kind === "offline");
  assert.deepEqual([offline.data.online, offline.data.heardAt, offline.data.identity], [false, new Date(last_touched).toISOString(), usual.identity]);
  assert.deepEqual((await turns()).sort(), [["offline", "usual"], ["problem", "offline"]]);
  await passed(patient, 61);
  await check();
  await check();
  assert.deepEqual(await turns(), [["offline", "patient"]], "once");

  // The switch is turned on and off again while the device is silent, so a problem starts and ends.
  for (const on of [true, false]) {
    await call("PUT", `deviceprofiles/${profile.id}`, { as: ADMIN, body: { problems: { offline: { on } } } });
    await check();
    assert.deepEqual(await turns(), [["problem", "offline"]], "it isn't back");
  }
  await reading(patient.identity, { n: 1 });
  await reading(usual.identity, { n: 1 });
  await check();
  assert.deepEqual((await turns()).sort(), [["online", "patient"], ["online", "usual"], ["problem", "offline"]]);

  // Silent for so long that Hyphen forgot everything else about it.
  await passed(usual, 70);
  await check();
  await turns();
  await sql(`update event set created_at = created_at - interval '31 days' where device = $1`, [usual.id]);
  await passed(usual, 31 * 24 * 60);
  await forget(usual);
  assert.deepEqual((await sql("select kind from event where device = $1", [usual.id])).map(({ kind }) => kind), ["offline"]);
  await check();
  await turns();
  await reading(usual.identity, { n: 2 });
  await check();
  assert.deepEqual((await turns()).filter(([kind]) => kind !== "problem"), [["online", "usual"]]);
});

test("a problem that starts and ends, as it was then", async () => {
  const device = await onlineDevice();
  const mine = await listening(app(), { device: device.identity, kinds: ["problem"] });
  const beat = (bat) => deviceMessage("Hy/Post/Heartbeat", JSON.stringify({ device: device.identity, pow: { bat, v_cel: 3.7, solar_v: 1.2 } }));
  const open = async () => (await sql("select ended_at from device_problem where device = $1", [device.id])).map(({ ended_at }) => !ended_at);
  for (const bat of [20, 19, 18]) await beat(bat);
  await until("the problem starts", async () => (await open())[0]);
  await beat(12);
  await until("it is up to date", async () => (await sql("select detail from device_problem where device = $1", [device.id]))[0].detail.value === 12);
  for (const bat of [90, 91, 92]) await beat(bat);
  await until("the problem ends", async () => (await open())[0] === false);
  const events = await mine.events();
  assert.deepEqual(events.map(({ data }) => [data.kind, !!data.endedAt, data.device.identity]), [["battery", false, device.identity], ["battery", true, device.identity]], "not for every heartbeat");
  assert.equal(events[0].data.id, events[1].data.id);
  assert.notEqual(events[0].id, events[1].id);
});

test("after more than 30 days it is told what it missed", async () => {
  const site = await siteOf();
  const device = await onlineDevice({ site: site.id });
  const mine = await listening(app(), { site: site.id });
  for (const n of [1, 2, 3]) await reading(device.identity, { n });
  await sql(`update event set created_at = created_at - interval '31 days' where device = $1 and place < (select max(place) from event where device = $1)`, [device.id]);
  const old = await sql(`select created_at from event where device = $1 and created_at < now() - interval '30 days' order by place`, [device.id]);
  await forget(device);
  await forgetOld();
  assert.equal((await sql("select 1 from event where device = $1", [device.id])).length, 1);
  assert.equal((await sql("select 1 from device_streams where device = $1", [device.identity])).length, 4, "the messages stay");
  const { events, gap } = await mine.ask();
  assert.deepEqual(events, []);
  assert.ok(Date.parse(gap.from) <= Date.parse(gap.to) && Date.parse(gap.to) >= Date.parse(old.at(-1).created_at) && Date.parse(gap.to) < Date.now() - 30 * 864e5);
  assert.deepEqual((await mine.next()).gap, gap, "until it is done with that too");
  const then = await mine.next();
  assert.deepEqual([then.gap, then.events.map(({ data }) => data.content.n)], [null, [3]]);
});

test("a message and its event are both there, and only once", async () => {
  const device = await onlineDevice();
  const mine = await listening(app(), { device: device.identity });
  const same = JSON.stringify({ device: device.identity, __id: "one", n: 1 });
  await Promise.all([1, 2, 3, 4].map(() => deviceMessage(`Hy/Post/Reading/${device.identity}`, same)));
  await reading(device.identity, { n: 2 });
  assert.deepEqual((await mine.events()).map(({ data }) => data.content.n), [1, 2]);
  assert.equal((await sql(`select 1 from device_streams s where device = $1 and not exists (select 1 from event e where e.message = s.id)`, [device.identity])).length, 0);
  assert.equal((await sql("select 1 from event where device = $1", [device.id])).length, 3, "with the heartbeat at the start");
});

test("its listeners, and when one isn't needed any more", async () => {
  const device = await onlineDevice();
  const as = app();
  const mine = await listening(as, { device: device.identity }, "parabl");
  const at = Date.now();
  await reading(device.identity, { n: 1 });
  const [{ name, heardAt, behindSince }, ...more] = await read("listeners", {}, as);
  assert.deepEqual([name, more], ["parabl", []]);
  assert.ok(Math.abs(Date.parse(heardAt) - at) < 5000 && Date.parse(behindSince) >= at - 5000);
  assert.deepEqual(await read("listeners"), [], "not those of others");
  const end = (who) => call("DELETE", "apps/v1/listeners/parabl", { as: who });
  assert.equal((await end(app())).status, 404);
  assert.deepEqual((await end(as)).json, { name: "parabl" });
  assert.equal((await end(as)).status, 404);
  assert.deepEqual(await mine.events(), [], "with this name it starts again from now on");
  for (let n = 1; n < 20; n++) await listening(as, {}, `more-${n}`);
  const { status, message } = await program(as, "one-more").ask();
  assert.equal(status, 409);
  assert.match(message, /20 listeners at most/);
  assert.equal((await mine.ask()).status, 200);
});

test("asking often has a limit of its own", async () => {
  const as = app();
  const mine = await listening(as, {});
  const said = new Set();
  // The minute can end in between, so more than once around.
  for (let i = 0; i < 30 && !said.has(429); i++) for (const { status } of await Promise.all(Array.from({ length: 45 }, () => mine.ask({ limit: 0 })))) said.add(status);
  assert.deepEqual([...said].sort(), [200, 429]);
  assert.equal((await get("", {}, as)).status, 200, "it can still read");
});

/** What a copy worked on when it was killed waits for half a minute until another one takes it. The next tests don't. */
const clearUp = async () => {
  const work = new Queue("process-device-stream", { connection: { url: stack.redis } });
  await new Promise((r) => setTimeout(r, 500));
  for (const job of await work.getActive()) {
    await redis.del(work.toKey(`${job.id}:lock`));
    await job.remove();
  }
  await work.close();
};

describe("with two copies of Hyphen", () => {
  test("nothing is missing when messages come in from everywhere and everything breaks", async () => {
    const site = await siteOf();
    const devices = await Promise.all(Array.from({ length: 12 }, () => onlineDevice({ site: site.id })));
    let copy = await secondCopy();
    const as = app();
    const heard = new Map(), twice = new Set();
    let running = true, breaks = 0;
    const start = () => program(as, "count", { site: site.id, kinds: ["reading"] });
    let mine = start();
    await mine.next();
    /** Now and then it stops without a word in the middle of its work, and another run goes on. */
    const listen = async () => {
      for (let n = 1; ; n++) {
        const last = !running;
        const answer = await mine.ask({ wait: last ? 0 : 2, limit: 7 }, n % 2 ? stack.api : copy.api).catch(() => null);
        if (!answer) continue; // that copy went away
        assert.equal(answer.status, 200, answer.message);
        const { events, place } = answer;
        const stops = n % 5 === 0 && events.length > 3;
        for (const { id, data } of stops ? events.slice(0, 3) : events) heard.has(data.id) ? twice.add(id) : heard.set(data.id, id);
        if (stops) breaks++, (mine = start());
        else mine.finished(place);
        if (last && !events.length) return;
      }
    };
    let sent = 0;
    const say = (n, i, control) => {
      const { identity } = devices[i];
      return fetch(`${control}/device-message`, { method: "POST", body: JSON.stringify({ topic: `Hy/Post/Reading/${identity}`, message: JSON.stringify({ device: identity, n }) }) }).then(({ ok }) => ok && sent++, () => {});
    };
    const stored = async () =>
      (await sql(`select id from device_streams where device = any($1) and topic like 'Hy/Post/Reading%'`, [devices.map(({ identity }) => identity)])).map(({ id }) => id);
    try {
      const listener = listen();
      for (let n = 1; n <= 60; n++) {
        if (n === 20 || n === 40) {
          // In the middle of its work.
          const dying = Promise.all(devices.map((_, i) => say(n, i, copy.control)));
          await copy.stop();
          await dying;
          copy = await secondCopy();
        }
        await Promise.all(devices.map((_, i) => say(n, i, (n + i) % 2 ? stack.control : copy.control)));
      }
      let before = -1;
      await until("everything is stored", async () => before === (before = (await stored()).length));
      running = false;
      await listener;
    } finally {
      await copy.stop();
      await clearUp();
    }
    const ids = await stored();
    assert.ok(ids.length > 600 && breaks > 2 && twice.size > 0, `${ids.length} stored, ${breaks} breaks, ${twice.size} twice`);
    assert.deepEqual(ids.filter((id) => !heard.has(id)), [], "every message that is stored was heard");
    assert.equal(heard.size, ids.length);
    console.log(`${sent} sent, ${ids.length} stored, ${heard.size} heard, ${twice.size} of them twice, ${breaks} breaks`);
  });
});
