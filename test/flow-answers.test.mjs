// What another system answers: people can see it, and it can go on to the next one.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, make, sql, until } from "./support/api.mjs";
import { address, alone, answers, at, deliveries, deviceOf, draw, got, later, one, publish, quiet, runs, say, step, to, web } from "./support/flows.mjs";

const { VISITOR, MANAGER, USER_MANAGER } = ROLE;
const as = USER_MANAGER;
const json = (value) => ({ text: JSON.stringify(value) });
const answered = async (flow, id = "send", count = 1) =>
  until(`${count} answers`, async () => {
    const { json: all } = await call("GET", `flows/${flow.id}/answers?step=${id}`, { as: MANAGER });
    return all.length >= count && all;
  });
const check = async (document, flow) => (await call("POST", "flows/check", { as, body: { document, flow } })).json.problems.map(({ step: where, code }) => [where, code]);
const attempt = async (document, message, more = {}) => {
  const { status, json: trial, text } = await call("POST", "flows/try", { as, body: { document, message, ...more } });
  assert.ok(status < 300, text);
  return trial;
};
/** All of them, also when one starts the other. */
const allQuiet = async (...flows) => {
  for (let i = 0; i < 2; i++) for (const flow of flows) await quiet(flow);
};
const bodies = (path) => at(path).map(({ body }) => body);

describe("the last answers of a step", () => {
  alone("say what came back, how long it took and what was sent", async () => {
    const connection = await web({ signIn: "bearer", secrets: { token: "said-by-mistake" } });
    const from = await one({ name: "Pump" });
    const device = await deviceOf(from);
    answers["/told"] = { ...json({ id: 7, token: "said-by-mistake" }), status: 201, wait: 60 };
    const flow = await publish([to(connection, "/told")], { from });
    await say(device, { payload: { t: 3 } });
    await quiet(flow);
    const [{ id, at: when, took, sent, text, ...rest }] = await answered(flow);
    assert.deepEqual(rest, { device: { id: device.id, name: "Pump", identity: device.identity }, tries: 1, arrived: true, status: 201 });
    assert.deepEqual([JSON.parse(text), sent.method, sent.url, JSON.parse(sent.body), sent.headers.authorization], [{ id: 7, token: "•••" }, "POST", `${address}/told`, { device: device.identity, payload: { t: 3 } }, "Bearer •••"]);
    assert.ok(id && took >= 60 && took < 5000 && Date.now() - Date.parse(when) < 60_000, `${took} ${when}`);
    for (const [who, path, status] of [[VISITOR, `${flow.id}/answers?step=send`, 403], [MANAGER, `${randomUUID()}/answers?step=send`, 404], [MANAGER, "x/answers?step=send", 404]]) {
      assert.equal((await call("GET", `flows/${path}`, { as: who })).status, status, path);
    }
    assert.deepEqual((await call("GET", `flows/${flow.id}/answers?step=other`, { as })).json, []);
  });

  alone("also say why it didn't arrive, try by try", async () => {
    const connection = await web({ signIn: "bearer", secrets: { token: "said-by-mistake" } });
    const from = await one();
    const device = await deviceOf(from);
    answers["/moody"] = { status: 503, text: "Busy with said-by-mistake" };
    const flow = await publish([to(connection, "/moody")], { from });
    await say(device);
    await quiet(flow);
    answers["/moody"] = { status: 200, text: "Fine" };
    await later(flow, 11);
    const [second, first] = await answered(flow, "send", 2);
    assert.deepEqual([second.arrived, second.status, second.text, second.tries, second.reason], [true, 200, "Fine", 2, undefined]);
    assert.deepEqual([first.arrived, first.status, first.text, first.tries, first.reason], [false, 503, "Busy with •••", 1, "503 Service Unavailable: Busy with •••"]);
  });

  alone("are a few, for a day, and long ones are cut", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([to(connection, "/many")], { from });
    for (let n = 1; n <= 21; n++) await say(device, { n });
    await quiet(flow);
    const all = await until("the last of them", async () => {
      const found = await answered(flow, "send", 20);
      return JSON.parse(found[0].sent.body).n === 21 && found;
    });
    assert.deepEqual([all.length, JSON.parse(all.at(-1).sent.body).n], [20, 2]);
    answers["/many"] = { text: "x".repeat(40_000) };
    await say(device);
    await quiet(flow);
    const [long] = await until("the long one", async () => {
      const found = await answered(flow);
      return found[0].cut && found;
    });
    assert.equal(long.text.length, 32 * 1024);
  });
});

describe("an answer goes on", () => {
  alone("to the next step, once it has arrived", async () => {
    const connection = await web();
    const from = await one({ name: "River" });
    const device = await deviceOf(from);
    answers["/first"] = { status: 500 };
    const flow = await publish(
      [
        step("remember", { value: "{{ message.n }}", as: "last" }),
        to(connection, "/first", {}, "first"),
        step("fields", { rename: [{ from: "level", to: "height" }] }),
        to(connection, "/second/{{ device.name }}", { body: { got: "{{ message }}", topic: "{{ received.topic }}", last: "{{ found.last }}" } }, "second"),
      ],
      { from },
    );
    await say(device, { n: 1 });
    await quiet(flow);
    assert.deepEqual([at("/first").length, at("/second/River").length], [1, 0], "nothing goes on without an answer");
    answers["/first"] = json({ level: 4, unit: "m" });
    await later(flow, 11);
    assert.deepEqual(bodies("/second/River"), [{ got: { height: 4, unit: "m" }, topic: `Hy/Post/Reading/${device.identity}`, last: null }]);
    const all = await runs(flow);
    assert.deepEqual(all.map(({ state, step: where, wires }) => [state, where, wires]), [
      ["done", null, { "start>remember": 1, "remember>first": 1 }],
      ["done", "first", { "first>fields": 1, "fields>second": 1 }],
    ]);
    const live = (await call("GET", `flows/${flow.id}/live`, { as })).json;
    assert.deepEqual([live.came, live.steps.first.sent, live.steps.second.sent, live.wires["first>fields"]], [1, 1, 1, 1], "one message came in, not two");
  });

  alone("each item of a list by itself, or all together", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const steps = [to(connection, "/list", {}, "list"), to(connection, "/parts", {}, "parts"), to(connection, "/list", {}, "again"), to(connection, "/whole", {}, "whole")];
    steps[2].settings.whole = true;
    const flow = await publish(steps, { from, wires: [["start", "list"], ["list", "parts"], ["start", "again"], ["again", "whole"]].map(([a, b]) => ({ from: a, to: b })) });
    const goes = async (answer) => {
      got.length = 0;
      answers["/list"] = typeof answer === "string" ? { text: answer } : json(answer);
      await say(device, { n: 1 });
      await quiet(flow);
      return [bodies("/parts"), bodies("/whole")];
    };
    assert.deepEqual(await goes([{ a: 1 }, { a: 2 }]), [[{ a: 1 }, { a: 2 }], [[{ a: 1 }, { a: 2 }]]]);
    assert.deepEqual(await goes({ a: 1 }), [[{ a: 1 }], [{ a: 1 }]]);
    assert.deepEqual(await goes([]), [[], [[]]], "an empty list has nothing to go on with");
    const sent = { device: device.identity, n: 1 };
    assert.deepEqual(await goes(""), [[sent], [sent]], "without a word, the message goes on as it was sent");
    await goes(Array.from({ length: 1001 }, (_, i) => i));
    assert.deepEqual([bodies("/parts").length, bodies("/whole").length], [0, 1]);
    const { lost } = (await call("GET", `flows/lost?flow=${flow.id}`, { as })).json;
    assert.deepEqual(lost.map(({ step: where, problem }) => [where.id, problem.code]), [["list", "too_many"]]);
  });

  alone("also after the message broker, which only takes a message", async () => {
    const mqtt = await make("connections", { name: `m ${randomUUID()}`, service: "mqtt" }, as);
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("send", { connection: mqtt.id, action: "publish", values: { topic: "out/x", message: "{{ message.n }}" } }), to(connection, "/then", {}, "then")], { from });
    await say(device, { n: 5 });
    await quiet(flow);
    assert.deepEqual(bodies("/then"), [{ device: device.identity, n: 5 }]);
  });

  alone("and sending again never asks the first one twice", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    answers["/takes"] = json({ ok: 1 });
    answers["/refuses"] = { status: 400 };
    const steps = (path) => [to(connection, "/takes", {}, "takes"), step("set", { set: [{ field: "x", value: path }] }), to(connection, path, {}, "next")];
    const flow = await publish(steps("/refuses"), { from });
    await say(device);
    await quiet(flow);
    assert.deepEqual((await deliveries(flow)).map(({ step: where, state }) => [where, state]), [["takes", "delivered"], ["next", "failed"]]);
    // Also when a step before it was changed since then.
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw(steps("/better"), { from }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    const [, lost] = await deliveries(flow);
    assert.deepEqual((await call("POST", "flows/again", { as, body: { deliveries: [lost.id] } })).json, { count: 1, anew: 0, left: 0 });
    await quiet(flow);
    assert.deepEqual([at("/takes").length, bodies("/better")], [1, [{ ok: 1, x: "/refuses" }]]);
  });

  alone("when the first one is sent again through a changed flow, too", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const other = to(connection, "/other", {}, "other");
    answers["/late"] = { status: 400 };
    const steps = (value) => [step("set", { set: [{ field: "x", value }] }), to(connection, "/late", {}, "late"), to(connection, "/behind", {}, "behind"), other];
    const wires = [["start", "set"], ["set", "late"], ["late", "behind"], ["start", "other"]].map(([a, b]) => ({ from: a, to: b }));
    const flow = await publish(steps(1), { from, wires });
    await say(device);
    await quiet(flow);
    answers["/late"] = json({ fine: true });
    await call("PUT", `flows/${flow.id}`, { as, body: { draft: draw(steps(2), { from, wires }) } });
    await call("POST", `flows/${flow.id}/publish`, { as, body: {} });
    const lost = (await deliveries(flow)).find(({ state }) => state === "failed");
    assert.deepEqual((await call("POST", "flows/again", { as, body: { deliveries: [lost.id] } })).json, { count: 1, anew: 1, left: 0 });
    await quiet(flow);
    assert.deepEqual([bodies("/late").map(({ x }) => x), bodies("/behind"), at("/other").length], [[1, 2], [{ fine: true }], 1]);
  });

  alone("past messages go to the first ones, and their answers on from there", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    await say(device, { n: 1 });
    await until("it is stored", async () => (await sql("select 1 from device_streams where device = $1", [device.identity])).length);
    await sql("update device_streams set created_at = created_at - interval '1 minute' where device = $1", [device.identity]);
    answers["/old"] = json({ was: "old" });
    const flow = await publish([to(connection, "/old", {}, "old"), to(connection, "/on", {}, "on")], { from });
    const period = { from: new Date(Date.now() - 3600_000).toISOString(), to: new Date().toISOString() };
    assert.equal((await call("POST", `flows/${flow.id}/past`, { as, body: { ...period, steps: ["on"] } })).status, 400);
    const sent = await call("POST", `flows/${flow.id}/past`, { as, body: period });
    assert.equal(sent.json.messages, 1, sent.text);
    await quiet(flow);
    assert.deepEqual([at("/old").length, bodies("/on")], [1, [{ was: "old" }]]);
    const { past } = (await call("GET", `flows/${flow.id}/live`, { as })).json;
    assert.deepEqual(past.map(({ total, open }) => [total, open]), [[1, 0]]);
  });
});

describe("another flow starts from the answers", () => {
  alone("of every flow that sends there", async () => {
    const [first, second] = [await web(), await web()];
    const from = await one({ name: "Lake" });
    const device = await deviceOf(from);
    answers["/in"] = json([{ level: 1 }, { level: 2 }]);
    const listens = await publish([step("condition", { tests: [{ value: "{{ message.level }}", is: "above", than: 1 }] }), to(second, "/high", { body: { name: "{{ device.name }}", level: "{{ message.level }}" } })], { from: { kind: "connection", id: first.id }, wires: [{ from: "start", to: "condition" }, { from: "condition", out: "yes", to: "send" }] });
    const flow = await publish([to(first, "/in")], { from });
    await say(device);
    await allQuiet(flow, listens);
    assert.deepEqual(bodies("/high"), [{ name: "Lake", level: 2 }]);
    const live = (await call("GET", `flows/${listens.id}/live`, { as })).json;
    assert.deepEqual([live.came, live.wires], [2, { "start>condition": 2, "condition:yes>send": 1 }]);

    // Its trial goes by the same answers.
    const start = { from: { kind: "connection", id: first.id }, topics: [] };
    const messages = (await call("POST", "flows/messages", { as, body: { start } })).json;
    assert.deepEqual(messages.map(({ device: { name }, content, topic }) => [name, content, topic]), [1, 2].map((level) => ["Lake", { level }, `Hy/Post/Reading/${device.identity}`]));
    const trial = await attempt(listens.draft, { device: device.id, topic: messages[1].topic, content: messages[1].content });
    assert.deepEqual([trial.taken, JSON.parse(trial.steps.send.visits[0].sends.body)], [true, { name: "Lake", level: 2 }]);

    got.length = 0;
    await call("PUT", `flows/${listens.id}`, { as, body: { enabled: false } });
    await say(device);
    await allQuiet(flow, listens);
    assert.deepEqual([at("/in").length, at("/high").length], [1, 0], "it is off");
    const past = await call("POST", `flows/${listens.id}/past/count`, { as, body: { from: new Date(0).toISOString(), to: new Date().toISOString() } });
    assert.match(past.json.message, /doesn't store answers/);
    assert.equal((await call("DELETE", `connections/${first.id}`, { as })).status, 409, "a flow starts from it");
  });

  alone("but not in a circle", async () => {
    const [a, b, c] = [await web(), await web(), await web()];
    const from = (connection) => ({ from: { kind: "connection", id: connection.id } });
    assert.deepEqual(await check(draw([to(a, "/x")], from(a))), [["send", "goes_round"]]);
    const flow = await publish([to(b, "/x")], from(a));
    await publish([to(c, "/x")], from(b));
    assert.deepEqual(await check(draw([to(a, "/x"), to(b, "/y", {}, "fine")], { ...from(c), wires: [{ from: "start", to: "send" }, { from: "start", to: "fine" }] })), [["send", "goes_round"], ["fine", "goes_round"]], "through two others");
    assert.deepEqual(await check(draw([to(a, "/x")], from(b))), [["send", "goes_round"]]);
    assert.deepEqual(await check(draw([to(a, "/x")], from(b)), flow.id), [], "in place of the one that closed the circle");
    assert.deepEqual(await check(draw([to(a, "/x"), to(a, "/y", {}, "next")])), [], "a device sends once, so this ends");
    const made = await make("flows", { name: `f ${randomUUID()}`, draft: draw([to(a, "/x")], from(c)) }, as);
    const refused = await call("POST", `flows/${made.id}/publish`, { as, body: {} });
    assert.deepEqual([refused.status, /never end/.test(refused.json.message)], [400, true]);
    await call("DELETE", `flows/${made.id}`, { as });
  });

  alone("only of a system that says something", async () => {
    const mqtt = await make("connections", { name: `m ${randomUUID()}`, service: "mqtt" }, as);
    const connection = await web();
    for (const id of [mqtt.id, randomUUID(), undefined]) assert.deepEqual(await check(draw([to(connection, "/x")], { from: { kind: "connection", id } })), [["start", "no_start"]]);
    const high = (await make("highlights", { name: `h ${randomUUID()}`, unit: "" }, as).catch(() => null))?.id;
    if (high) assert.deepEqual(await check(draw([to(connection, "/x", { body: `{{ highlight.${high} }}` })], { from: { kind: "connection", id: connection.id === mqtt.id ? undefined : (await web()).id } })), [["send", "not_there"]]);
  });
});

describe("a trial of what follows", () => {
  alone("goes on with a real answer, or with one that somebody writes", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const steps = [to(connection, "/real", {}, "real"), to(connection, "/after", {}, "after")];
    const message = { device: device.id, topic: `Hy/Post/Reading/${device.identity}`, content: { n: 1 } };
    const document = draw(steps, { from });
    got.length = 0;
    const nobody = await attempt(document, message);
    assert.deepEqual([nobody.steps.real.visits[0].answer, nobody.steps.after, got.length], [{ from: "nobody" }, undefined, 0]);
    const written = await attempt(document, message, { answers: { real: [{ a: 1 }, { a: 2 }] } });
    assert.deepEqual([written.steps.real.visits[0].answer, written.steps.real.visits[0].went.map((one) => one.message), written.steps.after.count, written.wires], [{ from: "you" }, [{ a: 1 }, { a: 2 }], 2, { "start>real": 1, "real>after": 2 }]);

    answers["/real"] = json({ from: "them" });
    const flow = await publish([to(connection, "/real", {}, "elsewhere")], { from });
    await say(device);
    await quiet(flow);
    await answered(flow, "elsewhere");
    got.length = 0;
    const last = await attempt(document, message);
    const [{ answer, went }] = last.steps.real.visits;
    assert.deepEqual([answer.from, went.map((one) => one.message), JSON.parse(last.steps.after.visits[0].sends.body), got.length], ["last", [{ from: "them" }], { from: "them" }, 0], "of the same connection, whichever flow it was");
    assert.ok(Date.parse(answer.at) > Date.now() - 60_000);
    assert.equal((await attempt(draw(steps.slice(0, 1), { from }), message)).steps.real.visits[0].answer, undefined, "nothing follows");
  });
});

describe("the address of Parabl", () => {
  const signs = { authentication: "one-key", secret: "other-key" };
  test("is theirs, unless somebody runs their own", async () => {
    const service = (await call("GET", "connections/services", { as })).json.find(({ name }) => name === "parabl");
    assert.deepEqual(service.fields, [{ key: "address", title: "Address", kind: "address", default: "https://my.parabl.io" }]);
    const url = async (id) => {
      const document = draw([step("send", { connection: id, action: "send-readings", values: {} })]);
      return (await attempt(document, { content: { n: 1 } })).steps.send.visits[0].sends.url;
    };
    const theirs = await make("connections", { name: `p ${randomUUID()}`, service: "parabl", secrets: signs }, as);
    assert.equal(await url(theirs.id), "https://my.parabl.io/api/v1/devices/simplify");
    // One from before there was a choice.
    await sql(`update connection set "values" = '{}' where id = $1`, [theirs.id]);
    assert.equal(await url(theirs.id), "https://my.parabl.io/api/v1/devices/simplify");
    assert.ok((await call("PUT", `connections/${theirs.id}`, { as, body: { name: `q ${randomUUID()}`, values: {} } })).status < 300, "it stays there, so the keys stay too");
    const moved = await call("PUT", `connections/${theirs.id}`, { as, body: { values: { address: "https://parabl.example.test" } } });
    assert.deepEqual([moved.status, /enter what signs in there again/.test(moved.json.message)], [400, true]);
    const own = await make("connections", { name: `p ${randomUUID()}`, service: "parabl", values: { address: "https://parabl.example.test/base/" }, secrets: signs }, as);
    assert.equal(await url(own.id), "https://parabl.example.test/base/api/v1/devices/simplify");
  });

  alone("and what it stores goes on to somebody else", async () => {
    const parabl = await make("connections", { name: `p ${randomUUID()}`, service: "parabl", values: { address }, secrets: signs }, as);
    await call("PUT", `connections/${parabl.id}/inside`, { as: ROLE.ADMIN, body: { addresses: [new URL(address).host] } });
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("send", { connection: parabl.id, action: "send-readings", values: {} }), to(connection, "/entity", {}, "entity")], { from });
    const path = "/api/v1/devices/simplify";
    // It answers with one record, or with a list when there are several.
    for (const answer of [{ id: 1, station: 4 }, [{ id: 2, station: 4 }, { id: 2, station: 5 }]]) {
      answers[path] = json(answer);
      await say(device);
      await quiet(flow);
    }
    assert.deepEqual(bodies("/entity"), [{ id: 1, station: 4 }, { id: 2, station: 4 }, { id: 2, station: 5 }]);
    assert.equal(at(path)[0].headers.authentication, "one-key");
  });
});
