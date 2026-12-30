// What people let a flow write down to see what happens in it. It changes nothing.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, make, sql, until } from "./support/api.mjs";
import { alone, answers, at, deliveries, deviceOf, draw, one, publish, quiet, runs, say, step, to, web } from "./support/flows.mjs";

const { VISITOR, MANAGER, USER_MANAGER } = ROLE;
const as = USER_MANAGER;
const read = async (flow, query = "") => (await call("GET", `flows/${flow.id}/log${query}`, { as: MANAGER })).json;
const logged = (flow, count, query) =>
  until(`${count} lines`, async () => {
    const all = await read(flow, query);
    return all.length >= count && all;
  });
const texts = (lines) => lines.map(({ step: where, text }) => [where, text]);
const check = async (steps, start) => {
  const { problems, warnings } = (await call("POST", "flows/check", { as, body: { document: draw(steps, start) } })).json;
  return [problems, warnings].map((all) => all.map(({ step: where, code }) => (where ? `${where} ${code}` : code)));
};
const attempt = async (document, message) => {
  const { status, json, text } = await call("POST", "flows/try", { as, body: { document, message } });
  assert.ok(status < 300, text);
  return json;
};

describe("a log step", () => {
  test("needs no settings, and may be the end of a way", async () => {
    assert.deepEqual(await check([step("log")]), [[], ["sends_nothing"]]);
    assert.deepEqual(await check([step("log", { value: "{{ found.gone }}" })]), [["log not_there"], ["sends_nothing"]]);
  });

  alone("writes down what comes to it, and lets it go on as it is", async () => {
    const from = await one({ name: "Pump" });
    const device = await deviceOf(from);
    const flow = await publish(
      [step("set", { set: [{ field: "level", value: "{{ message.payload.t }}" }] }), step("log"), to(await web(), "/logged")],
      { from },
    );
    await say(device, { payload: { t: 3 } });
    await quiet(flow);
    const [{ id, at: when, text, ...rest }] = await logged(flow, 1);
    const topic = `Hy/Post/Reading/${device.identity}`;
    assert.deepEqual(rest, { step: "log", topic, device: { id: device.id, name: "Pump", identity: device.identity } });
    assert.deepEqual(JSON.parse(text), { device: device.identity, payload: { t: 3 }, level: 3 });
    assert.ok(id && Math.abs(Date.now() - Date.parse(when)) < 60_000, when);
    assert.deepEqual(at("/logged").map(({ body }) => body), [JSON.parse(text)], "the same goes on");
    assert.deepEqual((await runs(flow)).map(({ state }) => state), ["done"]);
  });

  alone("has the newest first, of all steps or of one, and one value where somebody chose it", async () => {
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish(
      [step("log", {}, "before"), step("log", { value: "Now {{ message.payload.t }}" }, "words"), step("log", { value: "{{ message.payload.t }}" }, "value"), step("log", { value: "{{ message.payload.gone }}" }, "gone")],
      { from },
    );
    for (const t of [1, 2]) {
      await say(device, { payload: { t } });
      await quiet(flow);
    }
    const lines = texts(await logged(flow, 8));
    const whole = (t) => JSON.stringify({ device: device.identity, payload: { t } });
    const of = (t) => [["gone", ""], ["value", `${t}`], ["words", `"Now ${t}"`], ["before", whole(t)]];
    assert.deepEqual(lines, [...of(2), ...of(1)]);
    assert.deepEqual(texts(await read(flow, "?step=value")), [["value", "2"], ["value", "1"]]);
    assert.deepEqual(await read(flow, "?step=other"), []);
  });

  alone("also has what was found on the way", async () => {
    answers["/limit"] = { text: '{"most":5}' };
    const connection = await web();
    const from = await one();
    const ask = step("ask", { connection: connection.id, action: "request", as: "limit", values: { method: "GET", path: "/limit" } });
    const flow = await publish([ask, step("log")], { from });
    await say(await deviceOf(from), { payload: { t: 3 } });
    await quiet(flow);
    const [line] = await logged(flow, 1);
    assert.deepEqual(JSON.parse(line.found), { limit: { most: 5 } });
  });

  alone("stands behind a step that sends, too", async () => {
    answers["/told"] = { text: '[{"id":1},{"id":2}]' };
    const from = await one();
    const flow = await publish([to(await web(), "/told"), step("log")], { from });
    await say(await deviceOf(from));
    await quiet(flow);
    const lines = await logged(flow, 2);
    assert.deepEqual(texts(lines).sort(), [["log", '{"id":1}'], ["log", '{"id":2}']]);
    assert.equal((await deliveries(flow)).length, 1);
  });

  alone("keeps the last 50 of each step, a long one without its end, and for a day", async () => {
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("log", {}, "quiet"), step("each", { list: "{{ message.list }}" }), step("log", {}, "loud")], { from });
    await say(device, { list: Array.from({ length: 120 }, (_, n) => n) });
    await quiet(flow);
    const loud = await logged(flow, 50, "?step=loud");
    assert.deepEqual(loud.map(({ text }) => Number(text)), Array.from({ length: 50 }, (_, n) => 119 - n));
    assert.equal((await read(flow, "?step=quiet")).length, 1, "a busy one doesn't push out the others");
    await say(device, { list: [], long: "x".repeat(40_000) });
    await quiet(flow);
    const [long] = await until("the long one", async () => {
      const all = await read(flow, "?step=quiet");
      return all.length === 2 && all;
    });
    assert.deepEqual([long.cut, long.text.length], [true, 16 * 1024]);
  });

  test("is for people who may see flows", async () => {
    const flow = await make("flows", { name: `f ${randomUUID()}`, draft: draw([step("log")]) }, as);
    for (const [who, path, status] of [[VISITOR, `${flow.id}/log`, 403], [MANAGER, `${flow.id}/log`, 200], [MANAGER, `${randomUUID()}/log`, 404], [MANAGER, "x/log", 404]]) {
      assert.equal((await call("GET", `flows/${path}`, { as: who })).status, status, path);
    }
    assert.deepEqual(await read(flow), [], "it was never published");
    await sql("delete from flow where id = $1", [flow.id]);
  });
});

describe("console.log in code", () => {
  const code = (text, id = "code") => step("code", { code: text }, id);
  alone("is in the same log, also when the code fails after it", async () => {
    const from = await one();
    const flow = await publish([code('console.log("level", message.payload.t, { a: 1 }); return message;'), code('console.log("so far"); return message.gone.t;', "broken")], { from });
    await say(await deviceOf(from), { payload: { t: 3 } });
    await quiet(flow);
    assert.deepEqual(texts(await logged(flow, 2)), [["broken", '"so far"'], ["code", '"level 3 {\\"a\\":1}"']]);
    assert.deepEqual((await runs(flow)).map(({ state }) => state), ["failed"]);
  });
});

describe("a trial", () => {
  test("shows what would be in the log, and writes nothing down", async () => {
    const steps = [step("code", { code: 'console.log("one"); console.log("two"); return message;' }), step("log", { value: "{{ message.t }}" }), step("log", {}, "end")];
    const flow = await make("flows", { name: `f ${randomUUID()}`, draft: draw(steps) }, as);
    const trial = await attempt(draw(steps), { content: { t: 4 } });
    const said = (id) => trial.steps[id].visits.map(({ logged: lines }) => lines);
    assert.deepEqual([said("code"), said("log"), said("end")], [[["one", "two"]], [[4]], [[{ t: 4 }]]]);
    assert.deepEqual(await read(flow), []);
    await sql("delete from flow where id = $1", [flow.id]);
  });
});
