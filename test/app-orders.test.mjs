// What a program with a key can have a device do. An order goes out once, never late by accident, and the program hears what came of it.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, connected, createDevice, deviceMessage, make, onlineDevice, sql, stack, takeCalls, until } from "./support/api.mjs";
import { agent, use } from "./support/agents.mjs";
import { app, get, read } from "./support/apps.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const unique = (name) => `${name}_${randomUUID().slice(0, 8)}`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than Hyphen waits after a message of a device. It keeps talking, or its connection ends in just that moment. */
const aWhile = async (over = async () => false) => {
  for (const end = Date.now() + 6500; Date.now() < end && !(await over()); await pause(200)) await Promise.all([takeCallsOf(), read("")]);
};
const describeOne = (name, values = {}) => make("commanddescriptions", { type: "Function", name, ...values }, USER_MANAGER);
const register = async (device, functions, variables = []) => {
  await sql(`insert into device_registration (identity, functions, variables, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.identity, JSON.stringify(functions), JSON.stringify(variables)]);
  return device;
};
const online = async (functions, variables, values) => register(await onlineDevice(values), functions, variables);
const offline = async (functions, variables, values) => register(await createDevice(values), functions, variables);

// The list of what was sent is shared, so each test looks for its own device.
const everything = [];
const takeCallsOf = async () => void everything.push(...(await takeCalls()));
const sent = async ({ identity }) => {
  await takeCallsOf();
  return everything.filter((c) => c.what === "published" && c.detail.topic.includes(`/${identity}/`)).map((c) => c.detail);
};
const goesOut = (device, count = 1) => until("it goes out", async () => (await sent(device)).length === count);
/** The device answers what it heard last. */
const answers = async (device, value) => {
  const { topic } = await until("the device hears it", async () => (await sent(device)).at(-1));
  const [, kind, name, id] = new RegExp(`/Post/(\\w+)/${device.identity}/([^/]+)/([^/]+)$`).exec(topic);
  await deviceMessage(`Hy/Post/${kind}/Result/${device.identity}/${name}/${id}`, JSON.stringify({ value, key: name, id: device.identity, request: id }));
};
const speaks = ({ identity }) => deviceMessage(`Hy/Post/Reading/${identity}`, JSON.stringify({ device: identity, payload: { a: 1 } }));

const runner = (values) => app({ may: "run", ...values });
const give = (device, body, as) => call("POST", `apps/v1/devices/${device.identity}/orders`, { as, body });
const gives = async (device, body, as) => {
  const { status, json, text } = await give(device, body, as);
  assert.equal(status, 200, text);
  return json;
};
const refused = async (status, words, device, body, as) => {
  const res = await give(device, body, as);
  assert.equal(res.status, status, `${JSON.stringify(body)}: ${res.text}`);
  assert.match(res.json.message, words);
};
const look = async (id, as, wait) => read(`orders/${id}`, wait && { wait }, as);
const back = (id, as) => call("DELETE", `apps/v1/orders/${id}`, { as, body: {} });
const rows = ({ identity }) => sql(`select * from device_config where identity = $1 order by created_at`, [identity]);
const check = async () => assert.equal((await fetch(`${stack.control}/check-problems`, { method: "POST" })).status, 200);
/** Hears what came of the orders of this app. */
const listening = async (as, more = {}) => {
  let done;
  const by = randomUUID();
  const next = async (wait = 0) => {
    const { status, json, text } = await call("POST", "apps/v1/listeners/orders", { as, body: { by, done, kinds: ["answer"], wait, ...more } });
    assert.equal(status, 200, text);
    done = json.place;
    return json.events;
  };
  assert.deepEqual(await next(), []);
  return next;
};
const states = (events) => events.map(({ data }) => data.state);

describe("orders of apps", { concurrency: 8 }, () => {
  test("a function runs, and the program gets the answer, also as an event", async () => {
    const name = unique("gate");
    await describeOne(name, { input: { kind: "number", min: 0, max: 100, unit: "%" }, refusals: [{ answer: "-1", reason: "The gate is stuck" }] });
    const site = await make("sites", { name: unique("River"), timezone: "UTC" });
    const device = await online([name], [], { name: unique("Dam"), site: site.id });
    const id = randomUUID();
    const as = runner({ id, name: "Water plan", sites: [site.id] });
    const [mine, other] = [await listening(as), await listening(runner())];

    const [order] = await Promise.all([gives({ identity: encodeURIComponent(device.name) }, { function: name, value: "40", wait: 20 }, as), answers(device, 40)]);
    const inShort = { id: device.id, identity: device.identity, name: device.name, site: site.id };
    const { id: key, givenAt, sentAt, ...rest } = order;
    assert.deepEqual(rest, { device: inShort, kind: "function", name, value: "40", state: "answered", answer: "40", unit: null, reason: null, until: null });
    assert.ok(Date.parse(sentAt) >= Date.parse(givenAt) && Date.now() - Date.parse(givenAt) < 5000);
    const [out] = await sent(device);
    assert.deepEqual([out.topic, out.message], [`Hy/Post/Function/${device.identity}/${name}/${key}`, "40"]);
    assert.deepEqual(await look(key, as), order);
    const [event] = await mine(5);
    assert.deepEqual([event.kind, event.data], ["answer", order]);

    // People and agents see which app it was.
    const [row] = (await call("GET", "devicesconfig", { as: MANAGER, query: { where: { identity: device.identity } } })).json;
    assert.deepEqual([row.meta.app, row.user], [{ id, name: "Water plan" }, null]);
    const [seen] = (await use("list_orders", { device: device.identity }, { as: agent() })).orders;
    assert.equal(seen.by, 'the app "Water plan"');

    const [stuck] = await Promise.all([gives(device, { function: name, value: "50", wait: 20 }, as), goesOut(device, 2).then(() => answers(device, -1))]);
    assert.deepEqual([stuck.state, stuck.answer, stuck.reason], ["refused", "-1", "The gate is stuck"]);
    assert.deepEqual(states(await mine(5)), ["refused"]);
    assert.deepEqual(await other(), [], "nobody else hears of it");
  });

  test("a variable is asked for, also by an app that only reads", async () => {
    const [level, plain] = [unique("level"), unique("plain")];
    await make("commanddescriptions", { type: "Variable", name: level, input: { kind: "number", unit: "l" } }, USER_MANAGER);
    const device = await online(["reboot"], [level, plain]);
    const as = app();
    const [order] = await Promise.all([gives(device, { variable: level, wait: 20 }, as), answers(device, 1250)]);
    assert.deepEqual([order.kind, order.state, order.answer, order.unit, order.value], ["variable", "answered", "1250", "l", ""]);
    await refused(403, /only reads.*admin.*Apps/, device, { function: "reboot" }, as);
    await refused(400, /takes no value/, device, { variable: plain, value: "5" }, as);
    assert.equal((await sent(device)).length, 1);
  });

  test("the same order goes out once, however often the program asks", async () => {
    const name = unique("pulse");
    const device = await online([name, "other"]);
    const as = runner();
    const id = randomUUID();
    const order = { id, function: name, value: "5" };
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => gives(device, { ...order, id: i % 2 ? id.toUpperCase() : id }, as)));
    assert.deepEqual(new Set(all.map((one) => one.id)), new Set([id]));
    await answers(device, 5);
    await until("the answer is there", async () => (await look(id, as)).state === "answered");
    const late = await gives(device, { ...order, wait: 20 }, as);
    assert.deepEqual([late.state, (await sent(device)).length, (await rows(device)).length], ["answered", 1, 1]);
    // Also once the device is away.
    await sql("update device set last_touched = now() - interval '1 day' where id = $1", [device.id]);
    assert.equal((await gives(device, order, as)).state, "answered");

    for (const other of [{ ...order, value: "6" }, { id, function: "other", value: "5" }, { ...order, value: undefined }]) await refused(409, /another order/, device, other, as);
    await refused(409, /another order/, device, order, runner());
    const [person] = await sql(`insert into device_config (id, identity, action_name, action_type, data, state, meta, created_at, updated_at) values ($1, $2, $3, 'Function', '5', 3, '{}', now(), now()) returning id`, [randomUUID(), device.identity, name]);
    await refused(409, /another order/, device, { ...order, id: person.id }, as);
    for (const who of [runner(), app()]) assert.equal((await get(`orders/${id}`, {}, who)).status, 404);
    for (const what of [person.id, randomUUID(), "x"]) assert.equal((await get(`orders/${what}`, {}, as)).status, 404);
    assert.equal((await back(id, runner())).status, 404);
  });

  test("what isn't for apps, isn't there or doesn't fit, isn't sent", async () => {
    const [never, wifi, elsewhere, minutes, plain, none] = ["never", "wifi", "elsewhere", "minutes", "plain", "none"].map(unique);
    await describeOne(never, { agents: "never" });
    await describeOne(wifi, { agents: "safe", input: { kind: "text", secret: true } });
    await describeOne(elsewhere, { agents: "safe", listed: false });
    await describeOne(minutes, { input: { kind: "number", min: 1, max: 15, whole: true, unit: "minutes" } });
    await describeOne(none, { input: { kind: "none" } });
    const site = await make("sites", { name: unique("Elsewhere"), timezone: "UTC" });
    const device = await online([never, wifi, elsewhere, minutes, plain, none, "otaUpdate", "a/b", "#"], ["level"]);
    const as = runner();
    for (const name of [never, wifi, elsewhere, "otaUpdate"]) await refused(403, /only for people/, device, { function: name, value: "x" }, as);
    for (const name of ["warp", "a/b", "#", "level"]) await refused(404, /has no function/, device, { function: name }, as);
    await refused(404, /has no variable/, device, { variable: plain }, as);
    for (const value of ["99", "1.5", ""]) await refused(400, /whole number from 1 to 15 \(minutes\)/, device, { function: minutes, value }, as);
    await refused(400, /takes no value/, device, { function: none, value: "1" }, as);
    await refused(404, /no device/, device, { function: plain }, runner({ sites: [site.id] }));
    await refused(409, /hasn't said/, await onlineDevice(), { function: plain }, as);
    for (const [body, words] of [
      [[], /"function"/], [{}, /"function"/], [{ function: plain, variable: "level" }, /"function"/], [{ function: " " }, /"function"/], [{ function: 5 }, /"function"/],
      [{ function: plain, value: 5 }, /"value" is a text/], [{ function: plain, value: "x".repeat(501) }, /"value"/], [{ function: plain, id: "5" }, /"id" is a UUID/], [{ function: plain, id: null }, /"id"/],
      [{ function: plain, wait: 26 }, /"wait"/], [{ function: plain, later: 0 }, /"later"/], [{ function: plain, later: 1441 }, /"later"/], [{ function: plain, later: "5" }, /"later"/], [{ function: plain, wait_minutes: 5 }, /wait_minutes/],
    ]) await refused(400, words, device, body, as);
    assert.deepEqual([await rows(device), await sent(device)], [[], []]);
    // Nobody described it, so nobody knows what its answers mean.
    const [done] = await Promise.all([gives(device, { function: plain, value: "3", wait: 20 }, as), answers(device, -1)]);
    assert.deepEqual([done.state, done.answer], ["answered", "-1"]);
  });

  test("a device that is offline only gets it later when the program says so", async () => {
    const name = unique("pump");
    const device = await offline([name], ["level"]);
    const as = runner();
    await refused(409, /offline.*nothing was sent.*"later"/, device, { function: name }, as);
    await refused(409, /offline/, device, { variable: "level" }, as);
    assert.deepEqual(await rows(device), []);

    const mine = await listening(as, { device: device.identity });
    const start = Date.now();
    const order = await gives(device, { function: name, value: "1", later: 30, wait: 20 }, as);
    assert.ok(Date.now() - start < 3000, "it doesn't hold up the program");
    assert.deepEqual([order.state, order.sentAt], ["waiting", null]);
    const left = Date.parse(order.until) - Date.now();
    assert.ok(left > 29 * 60_000 && left <= 30 * 60_000, order.until);
    await check();
    assert.deepEqual([await sent(device), await mine()], [[], []]);
    await speaks(device);
    await aWhile(async () => (await sent(device)).length > 0);
    await answers(device, 1);
    const done = await look(order.id, as, 20);
    assert.deepEqual([done.state, done.until], ["answered", null]);
    assert.deepEqual((await mine(5)).map(({ data }) => data), [done]);
  });

  test("without an answer nobody knows, and it isn't sent again", async () => {
    const [name, again] = [unique("dose"), unique("level")];
    const device = await online([name, again]);
    const as = runner();
    const mine = await listening(as);
    const order = await gives(device, { function: name, value: "1", wait: 20 }, as);
    assert.deepEqual([order.state, order.answer], ["unanswered", null]);
    assert.ok(order.sentAt);
    assert.deepEqual(states(await mine(5)), ["unanswered"]);
    await speaks(device);
    await aWhile();
    assert.equal((await sent(device)).length, 1);
    // Late is still an answer.
    await answers(device, 7);
    const [late] = await mine(5);
    assert.deepEqual([late.data.id, late.data.state, late.data.answer], [order.id, "answered", "7"]);
    await check();
    assert.deepEqual(await mine(), []);

    // What does no harm twice goes out again, as long as the program allows.
    await describeOne(again, { repeat: true });
    const repeated = await gives(device, { function: again, value: "3", later: 30, wait: 20 }, as);
    assert.deepEqual([repeated.state, !!repeated.sentAt, !!repeated.until], ["waiting", true, true]);
    const newer = await gives(device, { function: again, value: "4", later: 30 }, as);
    assert.equal(newer.state, "sent");
    const [older] = await mine(5);
    assert.deepEqual([older.data.id, older.data.state], [repeated.id, "canceled"], "an older value doesn't come back after it");
    await answers(device, 4);
    assert.deepEqual(states(await mine(5)), ["answered"]);
  });

  test("the program hears when an order can't go out any more", async () => {
    const [name, again] = [unique("pump"), unique("level")];
    await describeOne(again, { repeat: true });
    const device = await offline([name, again]);
    const as = runner();
    const mine = await listening(as);
    const [late, waits] = [await gives(device, { function: name, value: "1", later: 1 }, as), await gives(device, { function: name, value: "2", later: 5 }, as)];
    const repeated = await gives(device, { function: again, later: 1 }, as);
    const past = (id, more = {}) => sql(`update device_config set meta = meta || $2::jsonb, sent_count = $3 where id = $1`, [id, JSON.stringify({ until: new Date(Date.now() - 1000).toISOString(), ...more }), more.answerBy ? 1 : 0]);
    await past(late.id);
    await past(repeated.id, { answerBy: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await look(late.id, as)).state, "expired");
    await Promise.all([check(), check()]);
    await check();
    const events = await mine(5);
    assert.deepEqual(new Map(events.map(({ data }) => [data.id, data.state])), new Map([[late.id, "expired"], [repeated.id, "unanswered"]]));
    assert.equal(events.length, 2);
    assert.equal((await look(waits.id, as)).state, "waiting");
  });

  test("what still waits can be taken back, by the program or by an admin", async () => {
    const [name, again] = [unique("pump"), unique("level")];
    await describeOne(again, { repeat: true });
    const device = await offline([name, again]);
    const id = randomUUID();
    const [mine, other] = [runner({ id }), runner()];
    const heard = await listening(mine);
    const [a, b, c, foreign] = [await gives(device, { function: name, value: "1", later: 5 }, mine), await gives(device, { function: name, value: "2", later: 5 }, mine), await gives(device, { function: again, later: 5 }, mine), await gives(device, { function: name, value: "1", later: 5 }, other)];
    const taken = await back(a.id, mine);
    assert.deepEqual([taken.status, taken.json.state, taken.json.sentAt], [200, "canceled", null]);
    assert.equal((await back(a.id, mine)).json.state, "canceled");
    assert.deepEqual(states(await heard(5)), ["canceled"]);

    for (const role of [VISITOR, MANAGER, USER_MANAGER]) assert.equal((await call("DELETE", `apps/${id}/orders`, { as: role, body: {} })).status, 403, `role ${role}`);
    assert.equal((await call("DELETE", `apps/${id}/orders`, { as: mine, body: {} })).status, 403);
    assert.equal((await call("DELETE", `apps/v1/orders`, { as: ADMIN, body: {} })).status, 400);
    assert.deepEqual((await call("DELETE", `apps/${id}/orders`, { as: ADMIN, body: {} })).json, { canceled: 2 });
    assert.deepEqual(new Set((await heard(5)).map(({ data }) => data.id)), new Set([b.id, c.id]));
    assert.equal((await look(foreign.id, other)).state, "waiting");
    // Stopping the agents doesn't stop the apps.
    await call("POST", "agents/stop", { as: ADMIN, body: {} });
    assert.equal((await look(foreign.id, other)).state, "waiting");
    await call("PUT", "agents/rules", { as: ADMIN, body: { stopped: false } });

    // What is out can't be stopped.
    const here = await online([name]);
    const out = await gives(here, { function: name }, mine);
    assert.deepEqual([out.state, (await back(out.id, mine)).json.state], ["sent", "sent"]);
  });

  test("a program that goes round in circles doesn't flood a device", async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 8000) await pause(left + 50);
    const names = Array.from({ length: 65 }, (_, i) => `v${i}`);
    const [away, here] = [await offline(["pump"], names), await online([], names)];
    const [as, busy] = [runner(), app()];
    for (let i = 0; i < 10; i++) await gives(away, { function: "pump", value: String(i), later: 5 }, as);
    await refused(409, /10 orders.*wait.*Take one back/, away, { function: "pump", later: 5 }, as);
    assert.equal((await gives(away, { function: "pump", later: 5 }, runner())).state, "waiting");

    // However many at once: these don't wait for a device that is away.
    const all = await Promise.all(names.map((variable) => give(here, { variable }, busy)));
    for (const { status, text } of all) assert.ok([200, 429].includes(status), `${status}: ${text}`);
    const over = all.filter(({ status }) => status === 429);
    assert.deepEqual([over.length, all.filter(({ status }) => status === 200).length], [5, 60]);
    assert.match(over[0].json.message, /60 orders a minute.*again in \d+ second/);
    assert.equal((await rows(here)).length, 60);
  });
});

test("without the broker nothing is sent, and the program hears so at once", async () => {
  after(() => connected(true));
  const device = await online(["pump"]);
  const as = runner();
  const id = randomUUID();
  await connected(false);
  await refused(503, /can't reach.*nothing was sent/, device, { id, function: "pump" }, as);
  assert.equal((await gives(device, { function: "pump", value: "later", later: 5 }, as)).state, "waiting");
  assert.equal((await rows(device)).length, 1);
  await connected(true);
  assert.equal((await gives(device, { id, function: "pump" }, as)).state, "sent", "the same one can go out once it is back");
});
