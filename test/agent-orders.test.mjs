// What an assistant such as Claude can do with devices, and what holds it back.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, forgetOld, make, onlineDevice, patience, sign, sql, takeCalls, until } from "./support/api.mjs";
import { agent, ask, refusal, use } from "./support/agents.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const unique = (name) => `${name}_${randomUUID().slice(0, 8)}`;
const LOOKS = ["fleet_overview", "find_devices", "get_device", "latest_values", "get_payloads", "list_orders", "read_variable"];

const rules = async (values, as = ADMIN) => {
  const res = await call("PUT", "agents/rules", { as, body: values });
  assert.equal(res.status, 200, res.text);
  return res.json;
};
/** Functions as somebody described them, and a device that has them. */
const describeOne = (name, values = {}) => make("commanddescriptions", { type: "Function", name, ...values }, USER_MANAGER);
const register = async (device, functions, variables = []) => {
  await sql(`insert into device_registration (identity, functions, variables, created_at, updated_at) values ($1, $2, $3, now(), now())`, [device.identity, JSON.stringify(functions), JSON.stringify(variables)]);
  return device;
};
// The list of what was sent is shared, so each test looks for its own device.
const everything = [];
const sent = async ({ identity }) => {
  everything.push(...(await takeCalls()));
  return everything.filter((c) => c.what === "published" && c.detail.topic.includes(`/${identity}/`)).map((c) => c.detail);
};
/** The device answers what it is asked, as soon as it hears it. */
const answers = async (device, value) => {
  const { topic } = await until("the device hears it", async () => (await sent(device)).at(-1));
  const [, kind, name, id] = new RegExp(`/Post/(\\w+)/${device.identity}/([^/]+)/([^/]+)$`).exec(topic);
  await deviceMessage(`Hy/Post/${kind}/Result/${device.identity}/${name}/${id}`, JSON.stringify({ value, key: name, id: device.identity, request: id }));
};
const orders = ({ identity }) => sql(`select * from device_config where identity = $1 order by created_at`, [identity]);
const may = (what, values) => ({ as: agent({ may: what, ...values }) });

test("nothing an agent does reaches a device until an admin allows it", async () => {
  const device = await register(await onlineDevice(), ["reboot"], ["timezone"]);
  assert.deepEqual((await call("GET", "agents/rules", { as: MANAGER })).json, { control: false, stopped: false, orders: 10, looks: 60 });
  for (const [name, args] of [["read_variable", { variable: "timezone" }], ["run_function", { function: "reboot" }]])
    assert.match(await refusal(name, { device: device.identity, ...args }, may("all")), /admin.*Agents/, name);
  assert.deepEqual([await orders(device), await sent(device)], [[], []]);
  await use("get_device", { device: device.identity }, may("all"));

  for (const as of [VISITOR, MANAGER, USER_MANAGER]) assert.equal((await call("PUT", "agents/rules", { as, body: { control: true } })).status, 403, `role ${as}`);
  assert.equal((await call("GET", "agents/rules", { as: VISITOR })).status, 403);
  for (const wrong of [{}, { control: "yes" }, { orders: 0 }, { orders: 1.5 }, { looks: 100_000 }, { orders: null }, { power: true }])
    assert.equal((await call("PUT", "agents/rules", { as: ADMIN, body: wrong })).status, 400, JSON.stringify(wrong));
  assert.deepEqual(await rules({ control: true }), { control: true, stopped: false, orders: 10, looks: 60 });
});

describe("agents and devices", { concurrency: 8 }, () => {
  before(() => rules({ control: true, orders: 10 }));

  test("a connection has the tools it may use, and each says what it does to a device", async () => {
    const list = async (what) => (await ask("tools/list", {}, may(what))).result.tools;
    const names = async (what) => (await list(what)).map(({ name }) => name);
    assert.deepEqual(await names("look"), LOOKS);
    assert.deepEqual(await names("safe"), [...LOOKS, "run_safe_function"]);
    assert.deepEqual(await names("all"), [...LOOKS, "run_safe_function", "run_function"]);
    const label = Object.fromEntries((await list("all")).map(({ name, annotations: a }) => [name, [a.readOnlyHint, a.destructiveHint, a.openWorldHint]]));
    assert.deepEqual([label.read_variable, label.run_safe_function, label.run_function], [[true, false, false], [false, false, false], [false, true, false]]);

    const device = await register(await onlineDevice(), ["reboot"]);
    const hidden = await ask("tools/call", { name: "run_function", arguments: { device: device.identity, function: "reboot" } }, may("safe"));
    assert.ok(hidden.error || hidden.result?.isError, hidden.text);
    assert.deepEqual(await sent(device), []);
    for (const odd of [undefined, null, "everything", true]) assert.equal((await ask("tools/list", {}, may(odd))).status, 403, String(odd));
  });

  test("a variable is read from the device, and its answer comes back with its unit", async () => {
    const name = unique("tank");
    await make("commanddescriptions", { type: "Variable", name, input: { kind: "number", unit: "l" } }, USER_MANAGER);
    const device = await register(await onlineDevice({ name: unique("Farm") }), [], [name, "secretless"]);
    const [answer] = await Promise.all([use("read_variable", { device: device.name, variable: name }), answers(device, 1250)]);
    assert.deepEqual({ ...answer, at: undefined, sent_at: undefined }, { device: device.name, identity: device.identity, at: undefined, kind: "variable", name, state: "done", sent_at: undefined, answer: "1250", unit: "l", by: "you" });
    assert.match(await refusal("read_variable", { device: device.identity, variable: "humidity" }), new RegExp(`no variable "humidity".*${name}, secretless`));
  });

  test("a safe function runs, and the history of the device says which agent it was", async () => {
    const name = unique("gate");
    await describeOne(name, { agents: "safe", input: { kind: "choice", choices: [{ value: "1", label: "Open" }, { value: "0", label: "Shut" }] }, refusals: [{ answer: "-1", reason: "The gate is stuck" }] });
    const device = await register(await onlineDevice(), [name]);
    const [uid, id] = [randomUUID(), randomUUID()];
    const as = { as: agent({ id, name: "Night watch", may: "safe" }, { uid }) };
    const run = (value) => use("run_safe_function", { device: device.identity, function: name, value }, as);
    const [opened] = await Promise.all([run("1"), answers(device, 1)]);
    assert.deepEqual([opened.state, opened.sent, opened.answer, opened.means, opened.by], ["done", "1", "1", "Open", "you"]);
    assert.equal((await sent(device)).length, 1);
    const [row] = await orders(device);
    assert.deepEqual([row.user, row.meta.agent], [uid, { id, name: "Night watch" }]);

    const seen = (await call("GET", "devicesconfig", { as: MANAGER, query: { where: { identity: device.identity } } })).json[0];
    assert.equal(seen.meta.agent.name, "Night watch");
    const [other] = (await use("list_orders", { device: device.identity }, may("look"))).orders;
    assert.equal(other.by, 'the agent "Night watch"');

    const stuck = run("0");
    await until("the second order", async () => (await sent(device)).length === 2);
    await answers(device, -1);
    assert.deepEqual([(await stuck).state, (await stuck).reason], ["refused by the device", "The gate is stuck"]);
  });

  test("until somebody decides, a function needs approval, and some are never for agents", async () => {
    const [pump, never, wifi, elsewhere, plain] = ["pump", "never", "wifi", "elsewhere", "plain"].map(unique);
    await describeOne(pump, { input: { kind: "none" } });
    await describeOne(never, { agents: "never" });
    await describeOne(wifi, { agents: "safe", input: { kind: "text", secret: true } });
    await describeOne(elsewhere, { agents: "safe", listed: false });
    const device = await register(await onlineDevice(), [pump, never, wifi, elsewhere, plain, "otaUpdate", "a/b", "#", 5]);
    const about = (await use("get_device", { device: device.identity }, may("all"))).functions;
    assert.deepEqual(about.map(({ name, agents }) => [name, agents]), [[pump, "needs approval"], [never, "not for agents"], [wifi, "not for agents"], [plain, "needs approval"]]);

    const run = (tool, name, what = "all") => refusal(tool, { device: device.identity, function: name, value: "" }, may(what));
    for (const name of [never, wifi, elsewhere, "otaUpdate"]) for (const tool of ["run_safe_function", "run_function"]) assert.match(await run(tool, name), /isn't for agents.*person/i, `${tool} ${name}`);
    for (const name of ["a/b", "#"]) assert.match(await run("run_function", name), /no function/);
    for (const name of [pump, plain]) {
      assert.match(await run("run_safe_function", name), /needs approval.*run_function/, name);
      assert.match(await run("run_safe_function", name, "safe"), /needs approval.*person/, name);
    }
    assert.match(await run("run_function", "warp"), new RegExp(`no function "warp".*${pump}, ${plain}\\b`));
    assert.deepEqual(await sent(device), []);
    const [done] = await Promise.all([use("run_function", { device: device.identity, function: plain, value: "3" }, may("all")), answers(device, 7)]);
    // Nobody said what its answers mean.
    assert.deepEqual([done.state, done.answer], ["answered", "7"]);
  });

  test("a device that never said what it can do gets nothing", async () => {
    const device = await onlineDevice();
    assert.match(await refusal("run_function", { device: device.identity, function: "reboot" }, may("all")), /hasn't said/);
    const elsewhere = await make("sites", { name: unique("Elsewhere"), timezone: "UTC" });
    assert.match(await refusal("read_variable", { device: device.identity, variable: "x" }, may("all", { sites: [elsewhere.id] })), /no device/);
  });

  test("a value that the function doesn't take isn't sent", async () => {
    const [minutes, gate, plain] = ["minutes", "gate", "plain"].map(unique);
    await describeOne(minutes, { agents: "safe", input: { kind: "number", min: 1, max: 15, whole: true, unit: "minutes" } });
    await describeOne(gate, { agents: "safe", input: { kind: "choice", choices: [{ value: "1", label: "Open" }, { value: "0", label: "Shut" }] } });
    await describeOne(plain, { agents: "safe", input: { kind: "none" } });
    const device = await register(await onlineDevice(), [minutes, gate, plain]);
    for (const [name, value, said] of [
      [minutes, "99", /whole number from 1 to 15 \(minutes\)/],
      [minutes, "1.5", /whole number/],
      [minutes, undefined, /whole number/],
      [gate, "Open", /1 \(Open\).*0 \(Shut\)/],
      [plain, "1", /takes no value/],
    ])
      assert.match(await refusal("run_safe_function", { device: device.identity, function: name, ...(value && { value }) }, may("safe")), said, `${name} ${value}`);
    assert.deepEqual(await orders(device), []);
  });

  test("nothing is sent to a device that is offline, unless it may come late", async () => {
    const name = unique("pump");
    await describeOne(name, { agents: "safe", input: { kind: "none" } });
    const device = await register(await createDevice(), [name], ["level"]);
    const args = { device: device.identity, function: name };
    assert.match(await refusal("run_safe_function", args, may("safe")), /offline.*nothing was sent.*wait_minutes/is);
    assert.match(await refusal("read_variable", { device: device.identity, variable: "level" }), /offline/);
    assert.deepEqual(await orders(device), []);
    for (const wait_minutes of [0, 1441, 1.5]) assert.match(await refusal("run_safe_function", { ...args, wait_minutes }, may("safe")), /wait_minutes/);

    const waiting = await use("run_safe_function", { ...args, wait_minutes: 30 }, may("safe"));
    assert.equal(waiting.state, "waiting for the device");
    const left = Date.parse(waiting.waits_until) - Date.now();
    assert.ok(left > 29 * 60_000 && left <= 30 * 60_000, waiting.waits_until);
    assert.deepEqual(await sent(device), []);
    await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, payload: { a: 1 } }));
    await new Promise((resolve) => setTimeout(resolve, 5800));
    assert.equal((await sent(device)).length, 1, "after its next message");
  });

  test("an order without an answer isn't sent again later", async () => {
    const device = await register(await onlineDevice(), [], ["level"]);
    const { state, note } = await use("read_variable", { device: device.identity, variable: "level" });
    assert.match(state, /nobody knows whether it worked/);
    assert.match(note, /didn't answer/);
    await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, payload: { a: 1 } }));
    await new Promise((resolve) => setTimeout(resolve, 5800));
    assert.equal((await sent(device)).length, 1);
  });

  test("the same order isn't sent twice while the first one waits for its answer", async () => {
    const name = unique("pulse");
    await describeOne(name, { agents: "safe", input: { kind: "number" } });
    const device = await register(await onlineDevice(), [name]);
    const run = (value, wait) => use("run_safe_function", { device: device.identity, function: name, value, ...(wait && { wait_minutes: wait }) }, may("safe"));
    const first = run("1");
    await until("it is sent", async () => (await sent(device)).length === 1);
    const second = run("1");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await answers(device, 1);
    assert.deepEqual([(await first).state, (await second).state], ["done", "done"]);
    assert.match((await second).note, /already/);
    assert.equal((await sent(device)).length, 1);
    // Another value is another order, and so is the same one once the first is over.
    for (const value of ["2", "1"]) {
      const next = run(value);
      const count = value === "2" ? 2 : 3;
      await until("the next one", async () => (await sent(device)).length === count);
      await answers(device, Number(value));
      assert.equal((await next).state, "done");
    }

    const later = await register(await createDevice(), [name]);
    const many = await Promise.all(Array.from({ length: 5 }, () => ask("tools/call", { name: "run_safe_function", arguments: { device: later.identity, function: name, value: "1", wait_minutes: 5 } }, may("safe"))));
    assert.ok(many.some(({ result }) => !result.isError));
    assert.equal((await orders(later)).length, 1, "however many ask at once");
  });

  test("a connection gives 10 orders a minute at the most", async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 6000) await new Promise((resolve) => setTimeout(resolve, left + 50));
    const device = await register(await createDevice(), [], Array.from({ length: 12 }, (_, i) => `v${i}`));
    const [busy, other] = [may("look"), may("look")];
    const read = (i, options) => ask("tools/call", { name: "read_variable", arguments: { device: device.identity, variable: `v${i}`, wait_minutes: 1 } }, options);
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => read(i, busy)));
    const over = all.filter(({ result }) => result.isError);
    assert.equal(over.length, 2);
    assert.match(over[0].result.content[0].text, /10 orders a minute.*again in \d+ second/i);
    assert.equal((await orders(device)).length, 10);
    // Nobody else is slowed down.
    assert.ok(!(await read(11, other)).result.isError);
  });

  test("each connection has a record of what it did, for 90 days and without values", async () => {
    const [name, wifi] = [unique("gate"), unique("wifi")];
    await describeOne(name, { agents: "safe" });
    await describeOne(wifi, { input: { kind: "text", secret: true } });
    const device = await register(await onlineDevice({ name: unique("Dam") }), [name, wifi]);
    const [id, uid] = [randomUUID(), randomUUID()];
    const as = { as: agent({ id, may: "all" }, { uid }) };
    await use("find_devices", { text: "nothing" }, as);
    await Promise.all([use("run_safe_function", { device: device.name, function: name, value: "5" }, as), answers(device, 5)]);
    await refusal("run_function", { device: device.identity, function: wifi, value: "home|hunter2" }, as);

    const person = (role, who = randomUUID()) => sign({ uid: who, user: { uid: who, name: "x", role } });
    const calls = (who, query) => call("GET", `agents/${id}/calls`, { as: who, query });
    const { json, text, status } = await calls(person(MANAGER, uid));
    assert.equal(status, 200, text);
    assert.ok(!text.includes("hunter2"));
    assert.deepEqual(json.calls.map(({ tool, asked, problem }) => [tool, asked, !!problem]), [
      ["run_function", { device: device.identity, function: wifi }, true],
      ["run_safe_function", { device: device.name, function: name }, false],
      ["find_devices", { text: "nothing" }, false],
    ]);
    const [, ran] = json.calls;
    assert.deepEqual([ran.order.identity, ran.order.data, ran.order.value, ran.order.state, ran.device], [device.identity, "5", "5", 1, { id: device.id, name: device.name }]);
    assert.deepEqual(json.calls.map(({ device: about }) => about?.name), [device.name, device.name, undefined]);
    assert.ok(!(await sql("select asked::text from agent_call where agent = $1", [id])).some(({ asked }) => /hunter2/.test(asked)));

    assert.equal((await calls(person(USER_MANAGER))).json.calls.length, 3);
    assert.equal((await calls(person(MANAGER))).json.calls.length, 0, "only their own");
    assert.equal((await calls(person(VISITOR, uid))).status, 403);
    assert.equal((await calls(person(MANAGER, uid), { before: json.calls[1].createdAt })).json.calls.length, 1);
    assert.equal((await calls(person(MANAGER, uid), { before: "soon" })).status, 400);

    await sql(`update agent_call set created_at = now() - interval '91 days' where agent = $1 and tool = 'find_devices'`, [id]);
    await sql(`update agent_call set created_at = now() - interval '89 days' where agent = $1 and tool = 'run_function'`, [id]);
    await forgetOld();
    assert.deepEqual((await sql("select tool from agent_call where agent = $1 order by tool", [id])).map(({ tool }) => tool), ["run_function", "run_safe_function"]);
  });

  test("when a connection ends, its orders that still wait are canceled", async () => {
    const device = await register(await createDevice(), ["a", "b"]);
    const [id, uid] = [randomUUID(), randomUUID()];
    const wait = (name, options) => use("run_function", { device: device.identity, function: name, wait_minutes: 60 }, options);
    await wait("a", { as: agent({ id, may: "all" }, { uid }) });
    await wait("b", may("all"));
    const person = (role, who) => sign({ uid: who, user: { uid: who, name: "x", role } });
    const states = async () => (await orders(device)).map(({ state }) => state);
    assert.deepEqual((await call("DELETE", `agents/${id}/orders`, { as: person(MANAGER, randomUUID()) })).json, { canceled: 0 });
    assert.deepEqual(await states(), [0, 0]);
    assert.deepEqual((await call("DELETE", `agents/${id}/orders`, { as: person(MANAGER, uid) })).json, { canceled: 1 });
    assert.deepEqual(await states(), [2, 0]);
  });

  test("what agents may do with a function is one of three", async () => {
    const name = unique("f");
    const { id, agents } = await describeOne(name);
    assert.equal(agents, "ask");
    const change = (body) => call("PUT", `commanddescriptions/${id}`, { as: USER_MANAGER, body });
    assert.equal((await change({ agents: "always" })).status, 400);
    assert.equal((await change({ agents: null })).status, 400);
    assert.equal((await change({ agents: "never" })).json.agents, "never");
  });
});

describe("the brakes for all agents", () => {
  beforeEach(() => rules({ control: true, stopped: false, orders: 10, looks: 60 }));
  after(() => rules({ control: false, stopped: false, orders: 10, looks: 60 }));

  test("a tool answers before the device does, and says where to look later", async () => {
    await patience(0.2);
    try {
      const device = await register(await onlineDevice(), ["reboot"]);
      const { state, note } = await use("run_function", { device: device.identity, function: "reboot" }, may("all"));
      assert.equal(state, "sent, no answer yet");
      assert.match(note, /list_orders/);
    } finally {
      await patience();
    }
  });

  test("an admin changes how much a connection can do in a minute", async () => {
    await rules({ control: true, orders: 1, looks: 3 });
    const device = await register(await createDevice(), ["a", "b"]);
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 3000) await new Promise((resolve) => setTimeout(resolve, left + 50));
    const as = may("all");
    const run = (name) => ask("tools/call", { name: "run_function", arguments: { device: device.identity, function: name, wait_minutes: 5 } }, as);
    assert.ok(!(await run("a")).result.isError);
    assert.match((await run("b")).result.content[0].text, /1 order a minute/);
    await use("fleet_overview", {}, as);
    assert.match(await refusal("fleet_overview", {}, as), /3 look-ups a minute/);
    // One line in the record says that it went too far, not one for every try.
    for (let i = 0; i < 3; i++) await refusal("fleet_overview", {}, as);
    const [{ n }] = await sql(`select count(*)::int as n from agent_call where problem like '%3 look-ups%'`);
    assert.equal(n, 1);
  });

  test("turning control off keeps back what still waits", async () => {
    const device = await register(await createDevice(), ["a", "b"]);
    await use("run_function", { device: device.identity, function: "a", wait_minutes: 60 }, may("all"));
    const mine = await call("POST", "devicesconfig", { as: MANAGER, body: { identity: device.identity, actionName: "b", actionType: "Function", data: "" } });
    assert.equal(mine.status, 200);
    await rules({ control: false });
    assert.deepEqual((await orders(device)).map(({ state }) => state), [2, 0], "what a person sent stays");
  });

  test("anyone who can connect agents stops them all at once, and only an admin lets them in again", async () => {
    const device = await register(await createDevice(), ["a", "late"], ["level"]);
    await use("run_function", { device: device.identity, function: "a", wait_minutes: 60 }, may("all"));
    assert.equal((await call("POST", "agents/stop", { as: VISITOR })).status, 403);
    const { json, status } = await call("POST", "agents/stop", { as: MANAGER });
    assert.deepEqual([status, json], [200, { control: true, stopped: true, orders: 10, looks: 60 }]);
    assert.equal((await orders(device))[0].state, 2);
    for (const [name, args] of [["fleet_overview", {}], ["get_device", { device: device.identity }], ["run_function", { device: device.identity, function: "a", wait_minutes: 5 }]])
      assert.match(await refusal(name, args, may("all")), /stopped all agents/, name);

    // One that slipped through in the same moment is still held back when it should leave.
    await sql(`insert into device_config (identity, action_name, action_type, data, state, meta, created_at, updated_at) values ($1, 'late', 'Function', '', 0, $2, now(), now())`, [device.identity, JSON.stringify({ agent: { id: randomUUID(), name: "Late" } })]);
    await deviceMessage(`Hy/Post/Reading/${device.identity}`, JSON.stringify({ device: device.identity, payload: { a: 1 } }));
    await new Promise((resolve) => setTimeout(resolve, 5800));
    assert.deepEqual([(await sent(device)).length, (await orders(device)).at(-1).state], [0, 2]);

    assert.equal((await call("PUT", "agents/rules", { as: USER_MANAGER, body: { stopped: false } })).status, 403);
    await rules({ stopped: false });
    await use("fleet_overview", {}, may("all"));
  });
});
