// Trying a flow, watching it, and what happens with messages that didn't arrive.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, forgetOld, make, sql, takeCalls, until } from "./support/api.mjs";
import { address, alone, answers, at, deliveries, deviceOf, draw, got, later, one, publish, quiet, runs, say, step, to, web } from "./support/flows.mjs";

const { MANAGER, USER_MANAGER } = ROLE;
const as = USER_MANAGER;
const ask = async (path, body, method = "POST") => {
  const { status, json, text } = await call(method, `flows/${path}`, { as, body });
  assert.ok(status < 300, `${path}: ${status} ${text}`);
  return json;
};
const attempt = (steps, message, { start, ...more } = {}) => ask("try", { document: draw(steps, start), message, ...more });
const streams = (device) => sql("select id, topic, created_at from device_streams where device = $1 order by created_at", [device.identity]);
/** Said, and stored. */
const said = async (device, content, topic) => {
  const before = (await streams(device)).length;
  await say(device, content, topic);
  return until("it is stored", async () => (await streams(device))[before]);
};
const live = (flow, hours = 24) => ask(`${flow.id}/live?hours=${hours}`, undefined, "GET");
const lost = (query) => ask(`lost?${new URLSearchParams(query)}`, undefined, "GET");
const seen = (path) => at(path).map(({ body }) => body);
const shows = ({ steps }, id) => steps[id]?.visits[0];

describe("trying", () => {
  test("every step says what came and what went, and nothing leaves", async () => {
    const connection = await web({ signIn: "bearer", secrets: { token: "never-shown-token" } });
    const mqtt = await make("connections", { name: `m ${randomUUID()}`, service: "mqtt" }, as);
    const from = await one({ name: "Tries" });
    const device = await deviceOf(from);
    const { id } = await said(device, { payload: { t: 21.5 } });
    await takeCalls();
    got.length = 0;
    const steps = [
      step("fields", { in: ["payload"], rename: [{ from: "t", to: "temperature" }] }),
      step("condition", { tests: [{ value: "{{ message.payload.temperature }}", is: "above", than: 20 }] }),
      to(connection, "/tried/{{ device.name }}", { headers: { "x-more": "a" } }),
      step("send", { connection: mqtt.id, action: "publish", values: { topic: "out/{{ device.identity }}", message: "{{ message.payload }}" } }, "out"),
      to(connection, "/cold", {}, "cold"),
    ];
    const wires = [["start", "fields"], ["fields", "condition"], ["condition", "send", "yes"], ["condition", "out", "yes"], ["condition", "cold", "no"]].map(([a, to, out]) => ({ from: a, to, ...(out && { out }) }));
    const trial = await attempt(steps, { stored: id }, { start: { from, wires } });
    assert.equal(trial.taken, true);
    assert.deepEqual(trial.wires, { "start>fields": 1, "fields>condition": 1, "condition:yes>send": 1, "condition:yes>out": 1 });
    const first = shows(trial, "fields");
    assert.deepEqual([first.came.message.payload, first.went[0].message.payload], [{ t: 21.5 }, { temperature: 21.5 }]);
    assert.equal(shows(trial, "condition").went[0].out, "yes");
    assert.deepEqual(shows(trial, "send").sends, {
      kind: "request", method: "POST", url: `${address}/tried/Tries`, body: JSON.stringify({ device: device.identity, payload: { temperature: 21.5 } }),
      headers: { "user-agent": "Hyphen", "content-type": "application/json", "x-more": "a", authorization: "Bearer •••" },
    });
    assert.deepEqual(shows(trial, "out").sends, { kind: "publish", topic: `out/${device.identity}`, message: '{"temperature":21.5}' });
    assert.equal(trial.steps.cold, undefined);
    assert.doesNotMatch(JSON.stringify(trial), /never-shown/);
    assert.deepEqual([got.length, (await takeCalls()).filter(({ what }) => what === "published").length, (await sql("select count(*)::int as n from flow_run where stored = $1", [id]))[0].n], [0, 0, 0]);

    const changed = await attempt(steps, { stored: id, content: { payload: { t: 5 } } }, { start: { from, wires } });
    assert.deepEqual([shows(changed, "condition").went[0].out, shows(changed, "cold").sends.url], ["no", `${address}/cold`]);
    const other = await attempt(steps, { topic: "a/b", content: { payload: { t: 5 } } }, { start: { from, wires } });
    assert.deepEqual([other.taken, shows(other, "fields").went[0].message], [false, { payload: { temperature: 5 } }]);
  });

  test("an unfinished step stops it there, and says why", async () => {
    const from = await one();
    const { id } = await said(await deviceOf(from));
    const trial = await attempt([step("set", { set: [{ field: "a", value: 1 }] }), step("send", {}), step("wait", { seconds: 5 }, "loose")], { stored: id }, { start: { from, wires: [{ from: "start", to: "set" }, { from: "set", to: "send" }, { from: "set", to: "loose" }] } });
    assert.deepEqual(shows(trial, "send").problems.map(({ code }) => code), ["no_connection"]);
    assert.equal(shows(trial, "set").went[0].message.a, 1);
    assert.deepEqual([shows(trial, "loose").waits, shows(trial, "loose").problems], [{ kind: "wait", seconds: 5 }, []], "it leads nowhere yet, but it works");
  });

  test("goes on at once where it would wait, and collects what comes together", async () => {
    const connection = await web();
    const from = await one();
    const { id } = await said(await deviceOf(from), { list: [1, 2, 3] });
    const row = [step("each", { list: "{{ message.list }}" }), step("pace", { seconds: 60 }), step("collect", { seconds: 300 }), to(connection, "/x")];
    const trial = await attempt(row, { stored: id }, { start: { from } });
    assert.deepEqual([trial.steps.pace.count, shows(trial, "pace").waits, shows(trial, "collect").waits], [3, { kind: "pace", seconds: 60 }, { kind: "collect", seconds: 300 }]);
    assert.deepEqual([trial.steps.send.count, shows(trial, "send").sends.body], [1, "[1,2,3]"]);
    const many = await attempt(row, { stored: id, content: { list: Array.from({ length: 200 }, (_, i) => i) } }, { start: { from } });
    assert.deepEqual([many.steps.pace.count, many.steps.pace.visits.length], [200, 20]);
  });

  test("asks nobody, unless somebody says so", async () => {
    const connection = await web();
    const from = await one();
    const { id } = await said(await deviceOf(from));
    answers["/question"] = { text: '{"level":3}' };
    got.length = 0;
    const row = [step("ask", { connection: connection.id, action: "ask", values: { path: "/question" }, as: "back" }), to(connection, "/y", { body: "{{ found.back.level }}" })];
    const services = (await call("GET", "connections/services", { as })).json.find(({ name }) => name === "web");
    row[0].settings.action = services.actions.find(({ uses }) => uses?.includes("ask")).name;
    const start = { from };
    const none = await attempt(row, { stored: id }, { start });
    assert.deepEqual([got.length, shows(none, "ask").asks.url, shows(none, "ask").went, none.steps.send], [0, `${address}/question`, [], undefined]);
    const pretend = await attempt(row, { stored: id }, { start, answers: { ask: { level: 9 } } });
    assert.deepEqual([got.length, shows(pretend, "send").sends.body], [0, "9"]);
    const really = await attempt(row, { stored: id }, { start, ask: ["ask"] });
    assert.deepEqual([got.length, shows(really, "ask").went[0].found, shows(really, "send").sends.body], [1, { back: { level: 3 } }, "3"]);
  });

  test("compares with the message before it, as it would for real", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const first = await said(device, { n: 1 });
    const second = await said(device, { n: 1 });
    const third = await said(device, { n: 2 });
    const row = [step("remember", { value: "{{ message.n }}", as: "last" }), step("changed", { values: ["{{ message.n }}"] }), to(connection, "/z", { body: { last: "{{ found.last.value }}" } })];
    const body = async ({ id }) => shows(await attempt(row, { stored: id }, { start: { from } }), "send")?.sends.body;
    assert.deepEqual([await body(first), await body(second), await body(third)], ["{}", undefined, '{"last":1}']);
  });

  test("the messages to choose from are the ones the flow would get", async () => {
    const [north, south] = [await make("sites", { name: "N", timezone: "UTC" }), await make("sites", { name: "S", timezone: "UTC" })];
    const [a, b] = [await createDevice({ name: "A", site: north.id }), await createDevice({ name: "B", site: south.id })];
    for (const n of [1, 2]) await said(a, { n });
    await said(b, { n: 3 });
    await said(a, { n: 4 }, `Hy/Post/Heartbeat/${a.identity}`);
    await said(a, { n: 5 }, `Hy/Post/Maintain/${a.identity}`);
    const messages = async (from, topics = []) => (await ask("messages", { start: { from, topics } })).map(({ content }) => content.n);
    assert.deepEqual(await messages({ kind: "site", id: north.id }), [2, 1]);
    assert.deepEqual((await messages({ kind: "everything" })).slice(0, 3), [3, 2, 1]);
    assert.deepEqual(await messages({ kind: "device", id: a.id }, ["Hy/Post/Heartbeat/#"]), [4]);
    assert.deepEqual(await messages({ kind: "device", id: a.id }, ["Hy/+/Heartbeat/+", "Hy/Post/Maintain/+"]), [5, 4]);
    assert.deepEqual(await messages({ kind: "site" }), []);
    const [newest] = await ask("messages", { start: { from: { kind: "site", id: north.id }, topics: [] } });
    assert.deepEqual([newest.device.name, newest.topic], ["A", `Hy/Post/Reading/${a.identity}`]);
    const older = await ask("messages", { start: { from: { kind: "site", id: north.id }, topics: [] }, before: newest.receivedAt });
    assert.deepEqual(older.map(({ content }) => content.n), [1]);
  });

  test("says what is wrong with a question", async () => {
    const document = draw([]);
    const refused = async (body, path = "try") => (await call("POST", `flows/${path}`, { as, body })).status;
    assert.equal(await refused({ document }), 400);
    assert.equal(await refused({ document, message: { stored: randomUUID() } }), 404);
    assert.equal(await refused({ document, message: { content: 1, device: randomUUID() } }), 400);
    assert.equal(await refused({ document: {}, message: { content: 1 } }), 400);
    assert.equal(await refused({ start: { from: { kind: "moon" } } }, "messages"), 400);
  });
});

describe("watching", () => {
  alone("counts along the wires, and says where something is stuck", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    Object.assign(answers, { "/no": { status: 400, text: "not like this" }, "/later": { status: 503, text: "" } });
    const steps = [to(connection, "/fine", {}, "fine"), to(connection, "/no", {}, "no"), to(connection, "/later", {}, "later"), step("wait", { seconds: 60 }), to(connection, "/end", {}, "end"), step("code", { code: "if (message.n === 2) throw new Error('two');\nreturn null;" })];
    const wires = [...["fine", "no", "later", "wait", "code"].map((id) => ({ from: "start", to: id })), { from: "wait", to: "end" }];
    const flow = await publish(steps, { from, wires });
    for (const n of [1, 2]) await say(device, { n });
    await quiet(flow);
    const now = await live(flow);
    assert.deepEqual([now.came, now.wires["start>fine"], now.wires["wait>end"]], [2, 2, undefined]);
    const { fine, no, later: trying, wait, code } = now.steps;
    assert.deepEqual([fine, no, { ...trying, problem: trying.problem.text }, wait, code.failed, code.problem.text], [
      { sent: 2, failed: 0, trying: 0, held: 0 },
      { sent: 0, failed: 2, trying: 0, held: 0, problem: { step: "no", code: "failed", values: { reason: "400 Bad Request: not like this" }, text: "400 Bad Request: not like this" } },
      { sent: 0, failed: 0, trying: 2, held: 0, problem: "503 Service Unavailable" },
      { sent: 0, failed: 0, trying: 0, held: 2 },
      1, "Line 1: Error: two",
    ]);
    const all = await ask("live", undefined, "GET");
    assert.deepEqual(all[flow.id], { came: 2, sent: 2, failed: 3, trying: 2 });
    await sql("update flow_run set created_at = created_at - interval '5 hours', finished_at = finished_at - interval '5 hours' where flow = $1", [flow.id]);
    assert.deepEqual([(await live(flow, 1)).came, (await live(flow, 1)).wires, (await live(flow, 24)).came], [0, {}, 2]);
    for (const hours of [0, 999, "x"]) assert.equal((await call("GET", `flows/${flow.id}/live`, { as, query: { hours: String(hours) } })).status, 400);
    assert.equal((await call("GET", `flows/${randomUUID()}/live`, { as })).status, 404);
  });
});

describe("what didn't arrive", () => {
  alone("is on one list, page by page, with where and why", async () => {
    const connection = await web();
    const from = await one({ name: "Lost" });
    const device = await deviceOf(from);
    answers["/lost"] = { status: 404, text: "" };
    const flow = await publish([step("code", { code: "if (message.n === 1) throw new Error('one');\nreturn message;" }), to(connection, "/lost")], { from });
    for (const n of [1, 2]) await say(device, { n });
    await quiet(flow);
    const { lost: list, more } = await lost({ flow: flow.id });
    const found = Object.fromEntries(list.map((one) => [one.kind, one]));
    assert.deepEqual([list.length, more], [2, false]);
    assert.deepEqual([found.run.step, found.run.problem.text, found.run.device.name, found.run.topic, found.run.flow.enabled], [{ id: "code", kind: "code" }, "Line 1: Error: one", "Lost", `Hy/Post/Reading/${device.identity}`, true]);
    assert.deepEqual([found.delivery.step.id, found.delivery.connection, found.delivery.problem.text, found.delivery.tries, !!found.delivery.receivedAt], ["send", connection.id, "404 Not Found", 1, true]);
    assert.deepEqual((await lost({ flow: flow.id, step: "code" })).lost.map(({ kind }) => kind), ["run"]);
    // Sixty at the very same time.
    await sql("insert into flow_delivery (flow, run, step, line, device, connection, action, content, state, problem, finished_at, created_at, updated_at) select flow, run, step, line, device, connection, action, content, 'failed', 'x', '2026-01-01', now(), now() from flow_delivery, generate_series(1, 60) where flow = $1", [flow.id]);
    const first = await lost({ flow: flow.id });
    const last = first.lost.at(-1);
    const second = await lost({ flow: flow.id, before: `${last.at},${last.id}` });
    assert.deepEqual([first.lost.length, first.more, second.lost.length, second.more, new Set([...first.lost, ...second.lost].map(({ id }) => id)).size], [50, true, 12, false, 62]);
    assert.equal((await call("GET", "flows/lost", { as, query: { before: "x" } })).status, 400);
  });

  alone("goes on where it stopped, so the others don't get it twice", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const each = step("each", { list: "{{ message.list }}", keep: "all" });
    const code = (text) => step("code", { code: text });
    const good = to(connection, "/good-one", { body: "{{ message }}" }, "good");
    const after = to(connection, "/after", { body: { one: "{{ message }}", of: "{{ found.all.list }}" } }, "after");
    const wires = [{ from: "start", to: "each" }, { from: "each", to: "good" }, { from: "each", to: "code" }, { from: "code", to: "after" }];
    const flow = await publish([each, good, code("if (message === 2) throw new Error('two');\nreturn message;"), after], { from, wires });
    await say(device, { list: [1, 2, 3] });
    await quiet(flow);
    assert.deepEqual([seen("/good-one"), seen("/after").map((body) => body.one)], [[1, 2, 3], [1, 3]]);
    const { lost: [stuck] } = await lost({ flow: flow.id });
    // The same code stops at the same message.
    assert.deepEqual(await ask("again", { runs: [stuck.id] }), { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.equal((await lost({ flow: flow.id })).lost.length, 1);
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw([each, good, code("return message * 10;"), after], { from, wires }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    await ask("again", { runs: [stuck.id] });
    await quiet(flow);
    assert.deepEqual([seen("/good-one"), seen("/after").at(-1), (await lost({ flow: flow.id })).lost], [[1, 2, 3], { one: 20, of: [1, 2, 3] }, []]);
    assert.deepEqual((await runs(flow))[0].wires, { "start>each": 1, "each>good": 3, "each>code": 3, "code>after": 3 });
  });

  alone("goes the new way when the step was changed", async () => {
    const connection = await web();
    const from = await one({ name: "Changed" });
    const device = await deviceOf(from);
    const sensor = await make("sensors", { name: `s ${randomUUID()}`, identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "analog", max: 0, meta: {} });
    await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, 'x:1', now(), now())", [device.id, sensor.id]);
    const highlight = await make("highlights", { name: `Level ${randomUUID()}`, sources: [{ sensor: sensor.id, key: "dist" }] });
    answers["/typo"] = { status: 404 };
    const remember = step("set", { set: [{ field: "extra", value: "yes" }] });
    const flow = await publish([remember, to(connection, "/typo", {}, "send"), to(connection, "/beside", {}, "beside")], { from, wires: [{ from: "start", to: "set" }, { from: "set", to: "send" }, { from: "set", to: "beside" }] });
    await say(device, { payload: { dist_1: 7 } });
    await quiet(flow);
    const fixed = to(connection, "/right/{{ device.name }}", { body: { level: `{{ highlight.${highlight.id} }}`, extra: "{{ message.extra }}" } }, "send");
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw([remember, fixed, to(connection, "/beside", {}, "beside")], { from, wires: [{ from: "start", to: "set" }, { from: "set", to: "send" }, { from: "set", to: "beside" }] }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    const { lost: [failed] } = await lost({ flow: flow.id });
    assert.deepEqual(await ask("again", { until: failed.at, flow: flow.id }), { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.deepEqual([seen("/right/Changed"), at("/typo").length, at("/beside").length, (await lost({ flow: flow.id })).lost], [[{ level: 7, extra: "yes" }], 1, 1, []]);
    assert.deepEqual((await deliveries(flow)).map(({ state }) => state).sort(), ["delivered", "delivered", "dropped"]);
  });

  alone("goes through a flow that was changed before the step, and only to where it didn't arrive", async () => {
    const connection = await web();
    const from = await one({ name: "Anew" });
    const device = await deviceOf(from);
    answers["/strict"] = () => (at("/strict").at(-1).body.temperature === undefined ? { status: 422 } : {});
    const rename = (to) => step("fields", { rename: [{ from: "t", to }], others: "drop" });
    const both = [to(connection, "/strict", {}, "strict"), to(connection, "/fine-anew", {}, "fine")];
    const wires = [{ from: "start", to: "changed" }, { from: "changed", to: "fields" }, { from: "fields", to: "strict" }, { from: "fields", to: "fine" }];
    const steps = (name) => [step("changed", { values: ["{{ message.t }}"] }), rename(name), ...both];
    const flow = await publish(steps("temp"), { from, wires });
    for (const t of [20, 21, 20]) await say(device, { t });
    await quiet(flow);
    assert.deepEqual([at("/strict").length, at("/fine-anew").length], [3, 3]);
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw(steps("temperature"), { from, wires }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    assert.deepEqual(await ask("again", { flow: flow.id, until: new Date().toISOString() }), { count: 3, anew: 3, left: 0 });
    await quiet(flow);
    assert.deepEqual(seen("/strict").slice(3).map(({ temperature }) => temperature).sort(), [20, 20, 21], "each of them, also the same value twice");
    assert.equal(at("/fine-anew").length, 3, "nothing twice elsewhere");
    assert.deepEqual((await lost({ flow: flow.id })).lost, []);
    const live = (await call("GET", `flows/${flow.id}/live`, { as })).json;
    assert.deepEqual([live.came, live.past, live.steps.strict.sent], [3, [], 3], "they came in once");
  });

  alone("a message that stopped does the same, also when its step is gone", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const bad = step("code", { code: "return message.a.b;" });
    const both = [to(connection, "/late", {}, "late"), to(connection, "/early", {}, "early")];
    const flow = await publish([bad, ...both], { from, wires: [{ from: "start", to: "code" }, { from: "start", to: "early" }, { from: "code", to: "late" }] });
    await say(device, { n: 1 });
    await quiet(flow);
    const instead = step("set", { set: [{ field: "extra", value: "yes" }] }, "instead");
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw([instead, ...both], { from, wires: [{ from: "start", to: "instead" }, { from: "instead", to: "late" }, { from: "instead", to: "early" }] }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    const { lost: [stopped] } = await lost({ flow: flow.id });
    assert.deepEqual(await ask("again", { runs: [stopped.id] }), { count: 1, anew: 1, left: 0 });
    await quiet(flow);
    assert.deepEqual([seen("/late").map(({ n, extra }) => [n, extra]), at("/early").length, (await lost({ flow: flow.id })).lost], [[[1, "yes"]], 1, []]);
  });

  alone("a part of a list goes on where it stopped, so the other parts don't arrive twice", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    let broken = true;
    answers["/part"] = () => (broken && at("/part").at(-1).body.v === 2 ? { status: 400 } : {});
    const steps = (value) => [step("set", { set: [{ field: "extra", value }] }), step("each", { list: "{{ message.list }}" }), to(connection, "/part", { body: { v: "{{ message }}" } })];
    const flow = await publish(steps("a"), { from });
    await say(device, { list: [1, 2, 3] });
    await quiet(flow);
    broken = false;
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw(steps("b"), { from }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    assert.deepEqual(await ask("again", { flow: flow.id, until: new Date().toISOString() }), { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.deepEqual(seen("/part").map(({ v }) => v), [1, 2, 3, 2]);
  });

  alone("all at once, only until then, or off the list", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    answers["/all"] = { status: 400 };
    const flow = await publish([to(connection, "/all", { body: "{{ message.n }}" })], { from });
    for (const n of [1, 2]) await say(device, { n });
    await quiet(flow);
    const { lost: [newest] } = await lost({ flow: flow.id });
    await new Promise((r) => setTimeout(r, 20));
    await say(device, { n: 3 });
    await quiet(flow);
    assert.equal((await call("POST", "flows/drop", { as: MANAGER, body: { flow: flow.id, until: newest.at } })).status, 403);
    assert.deepEqual(await ask("drop", { flow: flow.id, until: newest.at }), { count: 2 });
    delete answers["/all"];
    assert.deepEqual(await ask("again", { flow: flow.id, until: new Date().toISOString() }), { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.deepEqual([seen("/all"), (await lost({ flow: flow.id })).lost], [[1, 2, 3, 3], []]);
    for (const body of [{}, { until: "x" }, { runs: ["x"] }, { runs: "all" }]) {
      const { status, json } = await call("POST", "flows/again", { as, body });
      assert.ok(status === 400 || json.count === 0, JSON.stringify(body));
    }
  });

  alone("a step that is gone can't go on, and a collection stays together", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const collect = step("collect", { seconds: 60, count: 2 });
    const bad = step("code", { code: "throw new Error('no');" });
    const flow = await publish([collect, bad, to(connection, "/both")], { from });
    for (const n of [1, 2]) await say(device, { n });
    await quiet(flow);
    const { lost: [stopped, ...others] } = await lost({ flow: flow.id });
    assert.deepEqual([others.length, stopped.topic], [0, null]);
    // The parts of what is on the list stay with it.
    await sql("update flow_run set created_at = now() - interval '8 days' where flow = $1", [flow.id]);
    await forgetOld();
    assert.ok((await runs(flow)).filter(({ joined }) => joined).length === 1);
    const change = async (steps) => {
      await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw(steps, { from }) } });
      await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    };
    await change([collect, to(connection, "/both")]);
    assert.deepEqual(await ask("again", { runs: [stopped.id] }), { count: 0, anew: 0, left: 1 });
    await change([collect, step("code", { code: "return message;" }), to(connection, "/both")]);
    assert.deepEqual(await ask("again", { runs: [stopped.id] }), { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.deepEqual(seen("/both").map((body) => body.map(({ n }) => n)), [[1, 2]]);
  });
});

describe("a past period", () => {
  const hour = 60 * 60 * 1000;
  const period = (more = {}) => ({ from: new Date(Date.now() - 24 * hour).toISOString(), to: new Date().toISOString(), ...more });
  /** It was said an hour ago. */
  const earlier = (device, hours = 1) => sql("update device_streams set created_at = created_at - make_interval(hours => $2) where device = $1", [device.identity, hours]);

  alone("sends what the flow missed, in order, with its own time", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    for (const n of [1, 2, 3]) await said(device, { n });
    await said(device, { n: 0 }, `Hy/Post/Heartbeat/${device.identity}`);
    const flow = await publish([to(connection, "/past", { body: { n: "{{ message.n }}", at: "{{ received.at }}" } })], { from });
    await said(device, { n: 4 });
    await quiet(flow);
    await earlier(device);
    assert.deepEqual(await ask(`${flow.id}/past/count`, period()), { messages: 3, devices: 1, most: 100000, days: 7 });
    assert.equal((await ask(`${flow.id}/past/count`, period({ everything: true }))).messages, 4);
    assert.equal((await ask(`${flow.id}/past/count`, period({ to: new Date(Date.now() - 2 * hour).toISOString() }))).messages, 0);
    const { id, ...sent } = await ask(`${flow.id}/past`, period());
    assert.deepEqual(sent, { messages: 3, devices: 1 });
    await quiet(flow);
    assert.deepEqual(seen("/past").map(({ n }) => n), [4, 1, 2, 3]);
    const age = Date.now() - Date.parse(seen("/past")[1].at);
    assert.ok(age > 0.9 * hour && age < 1.2 * hour, `${age}`);
    const { past } = await live(flow);
    assert.deepEqual(past.map(({ startedAt, ...one }) => one), [{ id, total: 3, open: 0, stopped: 0 }]);
    assert.equal((await call("POST", `flows/${flow.id}/past`, { as, body: period() })).status, 400, "it has them all now");
  });

  alone("only to the destination that somebody chose", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("wait", { seconds: 30 }), to(connection, "/old-one", {}, "old"), to(connection, "/new-one", {}, "new")], { from, wires: [{ from: "start", to: "wait" }, { from: "wait", to: "old" }, { from: "wait", to: "new" }] });
    await said(device, { n: 1 });
    await quiet(flow);
    await later(flow, 31);
    await earlier(device);
    await ask(`${flow.id}/past`, period({ everything: true, steps: ["new"] }));
    await quiet(flow);
    await later(flow, 31);
    assert.deepEqual([at("/old-one").length, at("/new-one").length], [1, 2]);
    for (const body of [period({ steps: [] }), period({ steps: ["wait"] }), period({ from: "x" }), period({ to: new Date(0).toISOString() }), undefined]) {
      assert.equal((await call("POST", `flows/${flow.id}/past/count`, { as, body })).status, 400);
    }
  });

  alone("new messages don't wait for it, and aren't compared with it", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    for (let n = 1; n <= 25; n++) await said(device, { n, past: true });
    await earlier(device);
    answers["/mixed"] = { wait: 20 };
    const flow = await publish([step("remember", { value: "{{ message.n }}", as: "last" }), to(connection, "/mixed", { body: { n: "{{ message.n }}", past: "{{ message.past }}", last: "{{ found.last.value }}" } })], { from });
    await say(device, { n: 1000 });
    await quiet(flow);
    await ask(`${flow.id}/past`, period());
    await say(device, { n: 1001 });
    await until("the new one is there", () => seen("/mixed").some(({ n }) => n === 1001));
    const before = seen("/mixed").length;
    await quiet(flow);
    delete answers["/mixed"];
    const all = seen("/mixed");
    assert.ok(before < 20, `${before} came before it`);
    assert.equal(all.find(({ n }) => n === 1001).last, 1000);
    assert.deepEqual(all.filter(({ past }) => past).map(({ n, last }) => [last ?? 0, n]), Array.from({ length: 25 }, (_, i) => [i, i + 1]), "and they know each other");
  });

  alone("after a stop, each destination gets only what it didn't get", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    for (let n = 1; n <= 8; n++) await said(device, { n });
    await earlier(device);
    answers["/slow"] = { wait: 150 };
    const n = { body: "{{ message.n }}" };
    const flow = await publish([to(connection, "/slow", n, "slow"), to(connection, "/quick", n, "quick")], { from, wires: [{ from: "start", to: "slow" }, { from: "start", to: "quick" }] });
    const { id } = await ask(`${flow.id}/past`, period());
    await until("the quick one has all", () => at("/quick").length === 8);
    await ask(`${flow.id}/past/stop`, { past: id });
    await quiet(flow);
    assert.ok(at("/slow").length < 8, "it was stopped");
    delete answers["/slow"];
    assert.equal((await ask(`${flow.id}/past/count`, { ...period(), steps: ["quick"] })).messages, 0);
    await ask(`${flow.id}/past`, period());
    await quiet(flow);
    assert.deepEqual([seen("/slow"), seen("/quick")].map((all) => all.sort()), [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6, 7, 8]]);
  });

  alone("can be stopped, and needs a flow that runs", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    for (let n = 1; n <= 30; n++) await said(device, { n });
    await earlier(device);
    answers["/stops"] = { wait: 50 };
    const flow = await publish([to(connection, "/stops", { body: "{{ message.n }}" })], { from });
    await call("PUT", `flows/${flow.id}`, { as, body: { enabled: false } });
    assert.equal((await call("POST", `flows/${flow.id}/past`, { as, body: period() })).status, 400);
    await call("PUT", `flows/${flow.id}`, { as, body: { enabled: true } });
    const { id } = await ask(`${flow.id}/past`, period());
    await until("some went", () => at("/stops").length > 2);
    assert.ok((await ask(`${flow.id}/past/stop`, { past: id })).stopped > 5);
    await quiet(flow);
    delete answers["/stops"];
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(at("/stops").length < 30, `${at("/stops").length}`);
    const { past: [{ open, total, stopped }], came } = await live(flow);
    assert.deepEqual([open, total, stopped], [0, 30, 30 - at("/stops").length]);
    assert.equal(came, (await runs(flow)).filter(({ tries }) => tries > 0).length, "what was stopped before its turn didn't come in");
    // Later the rest can go, and nothing arrives twice.
    assert.equal((await ask(`${flow.id}/past/count`, period())).messages, stopped);
    await ask(`${flow.id}/past`, period());
    await quiet(flow);
    assert.deepEqual(seen("/stops").sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1));
    assert.equal((await ask(`${flow.id}/past/count`, period())).messages, 0);
    const draft = await make("flows", { name: `f ${randomUUID()}`, draft: draw([]) }, as);
    assert.equal((await call("POST", `flows/${draft.id}/past/count`, { as, body: period() })).status, 400);
    await call("DELETE", `flows/${draft.id}`, { as });
  });
});
