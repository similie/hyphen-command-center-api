// What each step of a flow does with one message. Nothing is saved or sent.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runFlow } from "./support/api.mjs";

const step = (kind, settings = {}, id = kind) => ({ id, kind, settings });
/** Steps in a row, and "end" that shows what comes out. */
const inRow = (...steps) => {
  const all = [...steps, step("send", { connection: "mqtt", action: "publish", values: { topic: "x" } }, "end")];
  return {
    format: 1,
    start: { from: { kind: "everything" }, topics: [] },
    steps: all,
    wires: all.map(({ id }, i) => ({ from: i ? all[i - 1].id : "start", to: id })),
  };
};
const through = async (steps, message, more = {}) => {
  const outcome = await runFlow({ document: inRow(...[steps].flat()), message, ...more });
  return { ...outcome, out: outcome.sends.map(({ content }) => content.step.message) };
};
const codes = ({ problems }) => problems.map(({ step, code, warning }) => [step, code, ...(warning ? ["warning"] : [])]);

describe("fields", () => {
  test("renames in every payload, and leaves the rest alone", async () => {
    const message = { device: "d", payload: { t: 1, h: 2, b_v: 3 }, "payload-1": { t: 4 }, date: "x" };
    const rename = [{ from: "t", to: "temperature" }, { from: "b_v", to: "battery_voltage" }];
    const { out, problems } = await through(step("fields", { in: ["payload*"], rename }), message);
    assert.deepEqual(out, [{ device: "d", payload: { temperature: 1, h: 2, battery_voltage: 3 }, "payload-1": { temperature: 4 }, date: "x" }]);
    assert.deepEqual(Object.keys(out[0]), ["device", "payload", "payload-1", "date"], "in the same order");
    assert.deepEqual(problems, []);
  });
  test("only the chosen ones, from the message itself", async () => {
    const { out } = await through(step("fields", { rename: [{ from: "a", to: "b" }], others: "drop" }), { a: 1, c: 2 });
    assert.deepEqual(out, [{ b: 1 }]);
  });
  test("says so when two fields of one message get the same name, and the last one wins", async () => {
    const rename = [{ from: "vwc", to: "vwc" }, { from: "vwc_1", to: "vwc" }];
    const both = await through(step("fields", { in: ["payload"], rename }), { payload: { vwc: 1, vwc_1: 2 } });
    assert.deepEqual(both.out, [{ payload: { vwc: 2 } }]);
    assert.deepEqual(codes(both), [["fields", "same_name", "warning"]]);
    const one = await through(step("fields", { in: ["payload"], rename }), { payload: { vwc_1: 2 } });
    assert.deepEqual([one.out, one.problems], [[{ payload: { vwc: 2 } }], []]);
  });
  test("readings that are text inside the message are read too", async () => {
    const { out } = await through(step("fields", { in: ["payload"], rename: [{ from: "t", to: "u" }] }), { payload: '{"t":1}' });
    assert.deepEqual(out, [{ payload: { u: 1 } }]);
  });
  test("a message without them goes on as it is", async () => {
    const { out, problems } = await through(step("fields", { in: ["payload"], rename: [{ from: "t", to: "u" }] }), { a: 1 });
    assert.deepEqual(out, [{ a: 1 }]);
    assert.equal(problems[0].warning, true);
  });
  test("a highlight brings the value under one name, whatever the device calls it", async () => {
    const id = randomUUID();
    const settings = { in: ["payload"], rename: [{ highlight: id, to: "temperature" }] };
    const of = (parameter, value) => ({ meaning: { [id]: [{ parameter, value }] } });
    assert.deepEqual((await through(step("fields", settings), { payload: { t: 210, h: 1 } }, of("t", 21))).out, [{ payload: { temperature: 21, h: 1 } }]);
    assert.deepEqual((await through(step("fields", settings), { payload: { temp: 22 } }, of("temp", 22))).out, [{ payload: { temperature: 22 } }]);
    const two = { meaning: { [id]: [{ parameter: "t_1", value: 1 }, { parameter: "t_2", value: 2 }] } };
    assert.deepEqual((await through(step("fields", settings), { payload: { t_1: 1, t_2: 2 } }, two)).out, [{ payload: { temperature: 1, temperature_2: 2 } }]);
    assert.deepEqual((await through(step("fields", settings), { payload: { h: 1 } })).out, [{ payload: { h: 1 } }], "nothing when it isn't there");
  });
});

describe("set", () => {
  const around = { device: { name: "River", site: { name: "North" } }, received: { topic: "a/b" } };
  test("fields from the device, from the message and made up", async () => {
    const settings = {
      set: [
        { field: "site", value: "{{ device.site.name }}" },
        { field: "payload.double", value: "{{ message.payload.t }}" },
        { field: "label", value: "{{ device.name }} at {{ message.payload.t }}" },
        { field: "list", value: [1, { t: "{{ message.payload.t }}" }] },
        { field: 'odd["a.b"]', value: true },
        { field: "none", value: "{{ message.nothing }}" },
      ],
      remove: ["date", "not.there"],
    };
    const { out, problems } = await through(step("set", settings), { payload: { t: 21.5 }, date: "x" }, { around });
    assert.deepEqual(out, [{ payload: { t: 21.5, double: 21.5 }, site: "North", label: "River at 21.5", list: [1, { t: 21.5 }], odd: { "a.b": true } }]);
    assert.deepEqual(problems, []);
  });
  test("one wire doesn't change what goes along another", async () => {
    const document = inRow(step("set", { set: [{ field: "payload.t", value: 0 }] }));
    document.steps.push(step("send", { connection: "mqtt", action: "publish", values: { topic: "y" } }, "plain"));
    document.wires.push({ from: "start", to: "plain" });
    const { sends } = await runFlow({ document, message: { payload: { t: 1 } } });
    assert.deepEqual(Object.fromEntries(sends.map((s) => [s.step, s.content.step.message.payload.t])), { end: 0, plain: 1 });
  });
  test("a value can't become a place for others, and nobody changes how objects work", async () => {
    assert.deepEqual(codes(await through(step("set", { set: [{ field: "t.x", value: 1 }] }), { t: 5 })), [["set", "not_object"]]);
    assert.deepEqual(codes(await through(step("set", { set: [{ field: "__proto__.x", value: 1 }] }), {})), [["set", "no_path"]]);
    const { out } = await through(step("set", { set: [{ field: "a", value: "{{ message.constructor.name }}" }] }), {});
    assert.deepEqual(out, [], "not a place in a message");
  });
});

describe("decode", () => {
  test("numbers in bytes", async () => {
    const parts = [
      { name: "level", at: 0, type: "uint16", scale: 0.01 },
      { name: "temp", at: 2, type: "int16", order: "little", offset: 1 },
      { name: "flag", at: 4, type: "uint8" },
    ];
    const bytes = Buffer.from([0x01, 0x41, 0xfe, 0xff, 7]);
    const hex = await through(step("decode", { field: "data", as: "hex", parts, to: "payload" }), { data: bytes.toString("hex") });
    assert.deepEqual(hex.out, [{ data: bytes.toString("hex"), payload: { level: 3.21, temp: -1, flag: 7 } }]);
    const base64 = await through(step("decode", { field: "data", as: "base64", parts }), { data: bytes.toString("base64") });
    assert.deepEqual(base64.out, [{ data: { level: 3.21, temp: -1, flag: 7 } }]);
  });
  test("text, also when it is the whole message", async () => {
    assert.deepEqual((await through(step("decode", { as: "json" }), '{"a":[1]}')).out, [{ a: [1] }]);
    assert.deepEqual((await through(step("decode", { field: "x", as: "base64" }), { x: Buffer.from("hé").toString("base64") })).out, [{ x: "hé" }]);
  });
  test("what can't be decoded stops there, and says why", async () => {
    for (const [settings, message, code] of [
      [{ field: "x", as: "json" }, { x: "{" }, "not_decoded"],
      [{ field: "x", as: "hex" }, { x: "zz" }, "not_decoded"],
      [{ field: "x", as: "hex", parts: [{ name: "a", at: 1, type: "uint16" }] }, { x: "0102" }, "not_decoded"],
      [{ field: "x", as: "json" }, { x: 5 }, "not_text"],
      [{ field: "x", as: "json" }, {}, "not_text"],
    ]) {
      const { out, ...outcome } = await through(step("decode", settings), message);
      assert.deepEqual([out, codes(outcome)], [[], [["decode", code]]], JSON.stringify(settings));
    }
  });
});

describe("code", () => {
  const code = (text) => step("code", { code: text });
  test("gets the message and what is around it, and gives a message back", async () => {
    const around = { device: { name: "River" }, received: { topic: "a/b" } };
    const { out } = await through(code("message.name = device.name + ' ' + received.topic + ' ' + found.x;\nreturn message;"), { a: 1 }, { around, found: { x: 9 } });
    assert.deepEqual(out, [{ a: 1, name: "River a/b 9" }]);
  });
  test("null stops the message, and nothing at all is a mistake", async () => {
    const stopped = await through(code("return null"), {});
    assert.deepEqual([stopped.out, stopped.problems], [[], []]);
    assert.deepEqual(codes(await through(code("message.a = 1"), {})), [["code", "nothing_back"]]);
  });
  test("has no way out of its box", async () => {
    const names = ["process", "require", "fetch", "setTimeout", "Buffer", "module", "XMLHttpRequest", "WebAssembly", "Worker"];
    const { out } = await through(code(`return [${names.map((n) => `typeof ${n}`)}]`), {});
    assert.deepEqual(out, [names.map(() => "undefined")]);
    for (const text of ["return this.constructor.constructor('return process')()", "return (function(){}).constructor('return globalThis.process.env')()"]) {
      const { out, ...outcome } = await through(code(text), {});
      assert.deepEqual([out, codes(outcome)], [[], [["code", "code"]]], text);
    }
    await through(code("globalThis.kept = 5; Array.prototype.map = null; return 1"), {});
    assert.deepEqual((await through(code("return [typeof kept, typeof [].map]"), {})).out, [["undefined", "function"]], "the next one starts clean");
  });
  test("a mistake has its line", async () => {
    const { problems } = await through(code("const a = 1;\n\nthrow new Error('no battery');"), {});
    assert.deepEqual(problems[0].values, { line: 3, reason: "Error: no battery" });
    assert.equal(problems[0].text, "Line 3: Error: no battery");
  });
  test("code that never ends, or takes everything, is stopped, and the next one works", async () => {
    for (const [text, code_] of [
      ["while (true) {}", "too_long"],
      ["return /^(a+)+$/.test('a'.repeat(40) + 'b')", "too_long"],
      ["function f() { return f() + 1 } return f()", "code"],
      ["let s = 'x'; while (true) s += s", "code"],
      ["return 'x'.repeat(2000000)", "too_big"],
      ["return new Promise(() => {})", "code"],
    ]) {
      const started = Date.now();
      assert.deepEqual(codes(await through(code(text), {})), [["code", code_]], text);
      assert.ok(Date.now() - started < 2500, text);
      assert.deepEqual((await through(code("return 1 + 1"), {})).out, [2], `after ${text}`);
    }
  });
  test("the rest of Hyphen goes on meanwhile", async () => {
    const slow = through(code("while (true) {}"), {});
    const started = Date.now();
    await through(step("set", { set: [{ field: "a", value: 1 }] }), {});
    assert.ok(Date.now() - started < 300, `${Date.now() - started} ms`);
    await slow;
  });
});

describe("directing", () => {
  const send = (id) => step("send", { connection: "mqtt", action: "publish", values: { topic: id } }, id);
  const fork = async (middle, outs, message, more) => {
    const document = { format: 1, start: { from: { kind: "everything" }, topics: [] }, steps: [middle, ...outs.map(send)], wires: [{ from: "start", to: middle.id }, ...outs.map((out) => ({ from: middle.id, out, to: out }))] };
    const { sends, wires } = await runFlow({ document, message, ...more });
    return { to: sends.map((s) => s.step), wires };
  };
  test("a condition has a yes and a no", async () => {
    const cases = [
      ["above", 5, 4, true], ["above", 4, 4, false], ["at_least", 4, 4, true], ["below", "3.5", 4, true], ["at_most", 5, 4, false],
      ["equal", "12.0", 12, true], ["equal", "a", "a", true], ["equal", null, 0, false], ["not_equal", "a", "b", true], ["equal", true, "true", true],
      ["one_of", "b", ["a", "b"], true], ["contains", "abc", "bc", true], ["contains", [1, 2], 2, true], ["starts_with", "abc", "ab", true],
      ["there", 0, undefined, true], ["there", null, undefined, false], ["missing", "", undefined, true], ["above", "x", 1, false], ["below", null, 1, false],
    ];
    for (const [is, value, than, right] of cases) {
      const settings = { tests: [{ value: "{{ message.v }}", is, than }] };
      const { to } = await fork(step("condition", settings), ["yes", "no"], { v: value });
      assert.deepEqual(to, [right ? "yes" : "no"], `${JSON.stringify(value)} ${is} ${JSON.stringify(than)}`);
    }
    const two = [{ value: "{{ message.a }}", is: "equal", than: 1 }, { value: "{{ message.b }}", is: "equal", than: 1 }];
    assert.deepEqual((await fork(step("condition", { tests: two }), ["yes", "no"], { a: 1 })).to, ["no"]);
    assert.deepEqual((await fork(step("condition", { tests: two, match: "any" }), ["yes", "no"], { a: 1 })).to, ["yes"]);
  });
  test("several paths: the first that is right, every one, or the other", async () => {
    const path = (id, least) => ({ id, tests: [{ value: "{{ message.v }}", is: "at_least", than: least }] });
    const settings = { paths: [path("high", 10), path("some", 1)] };
    const outs = ["high", "some", "other"];
    assert.deepEqual((await fork(step("paths", settings), outs, { v: 12 })).to, ["high"]);
    assert.deepEqual((await fork(step("paths", { ...settings, take: "every" }), outs, { v: 12 })).to, ["high", "some"]);
    const none = await fork(step("paths", settings), outs, { v: 0 });
    assert.deepEqual(none, { to: ["other"], wires: { "start>paths": 1, "paths:other>other": 1 } });
  });
  test("each item of a list becomes a message", async () => {
    const { out, wires } = await through([step("each", { list: "{{ message.items }}", keep: "whole" }), step("set", { set: [{ field: "of", value: "{{ found.whole.name }}" }] })], { name: "n", items: [{ a: 1 }, { a: 2 }] });
    assert.deepEqual(out, [{ a: 1, of: "n" }, { a: 2, of: "n" }]);
    assert.equal(wires["each>set"], 2);
    assert.deepEqual((await through(step("each", { list: "{{ message }}" }), { a: 1, b: 2 })).out, [{ key: "a", value: 1 }, { key: "b", value: 2 }]);
    assert.deepEqual(codes(await through(step("each", { list: "{{ message.items }}" }), {})), [["each", "not_list"]]);
    assert.deepEqual(codes(await through(step("each", { list: "{{ message }}" }), Array(1001).fill(0))), [["each", "too_many"]]);
  });
  test("lists in lists don't grow without end", async () => {
    const steps = [1, 2].map((i) => step("each", { list: "{{ message }}" }, `each${i}`));
    const { problems, out } = await through(steps, Array(200).fill(Array(200).fill(0)));
    assert.equal(problems.at(-1).code, "too_many");
    assert.ok(out.length < 10_000);
  });
  test("only when something changed", async () => {
    const settings = { values: ["{{ message.t }}"], difference: 0.5 };
    const now = 1_800_000_000_000;
    const first = await through(step("changed", settings), { t: 20 }, { now });
    assert.equal(first.out.length, 1);
    const memory = first.memory;
    assert.equal((await through(step("changed", settings), { t: 20.4 }, { now, memory })).out.length, 0);
    assert.equal((await through(step("changed", settings), { t: 20.5 }, { now, memory })).out.length, 1);
    const minutes = { ...settings, minutes: 60 };
    assert.equal((await through(step("changed", minutes), { t: 20 }, { now: now + 59 * 60_000, memory })).out.length, 0);
    assert.equal((await through(step("changed", minutes), { t: 20 }, { now: now + 60 * 60_000, memory })).out.length, 1);
    const items = [step("each", { list: "{{ message }}" }), step("changed", { values: ["{{ message.v }}"], group: "{{ message.id }}" })];
    assert.deepEqual((await through(items, [{ id: 1, v: 5 }, { id: 2, v: 5 }, { id: 1, v: 5 }])).out, [{ id: 1, v: 5 }, { id: 2, v: 5 }]);
  });
  test("what waits is put away with everything it knows", async () => {
    for (const [kind, settings, how] of [
      ["wait", { seconds: 60 }, { kind: "wait", seconds: 60 }],
      ["pace", { seconds: 2, per: "flow" }, { kind: "pace", seconds: 2, line: "flow", others: "wait" }],
      ["collect", { seconds: 60, count: 5 }, { kind: "collect", seconds: 60, count: 5, line: "device" }],
    ]) {
      const { parked, out } = await through(step(kind, settings), { a: 1 }, { found: { x: 1 } });
      assert.deepEqual([out, parked], [[], [{ step: kind, item: { message: { a: 1 }, found: { x: 1 } }, how, asked: 0 }]]);
      const later = await through(step(kind, settings), { a: 1 }, { entry: { step: kind, past: true } });
      assert.deepEqual(later.out, [{ a: 1 }], "and goes on behind the step");
    }
  });
});

describe("looking up", () => {
  const ask = { connection: "notebook", action: "write", values: { line: "{{ message.a }}" }, as: "page" };
  const use = step("set", { set: [{ field: "page", value: "{{ found.page.page }}" }] });
  test("asks, and the next steps know the answer", async () => {
    const { out, asked } = await through([step("ask", ask), use], { a: "x" }, { answers: { notebook: { answer: { page: 7 } } } });
    assert.deepEqual(out, [{ a: "x", page: 7 }]);
    assert.deepEqual(asked[0].content, { step: { line: "x" }, message: { a: "x" }, found: {}, device: null, received: null });
  });
  test("no answer: again later, then the way for failures, or a problem", async () => {
    const answers = { notebook: { reason: "away", again: 10 } };
    const first = await through([step("ask", ask), use], { a: "x" }, { answers });
    assert.deepEqual(first.parked.map(({ how, asked }) => [how, asked]), [[{ kind: "again", seconds: 10 }, 1]]);
    const second = await through([step("ask", ask), use], { a: "x" }, { answers, entry: { step: "ask", asked: 1 } });
    assert.deepEqual([second.asked[0].before, second.parked[0].asked], [1, 2]);
    const over = { notebook: { reason: "away" } };
    assert.equal((await through([step("ask", ask), use], { a: "x" }, { answers: over })).problems[0].text, "away");
    const document = inRow(step("ask", ask));
    document.wires.push({ from: "ask", out: "failed", to: "end" });
    const other = await runFlow({ document, message: { a: "x" }, answers: over });
    assert.deepEqual([other.sends.length, other.problems, other.wires["ask:failed>end"]], [1, [], 1]);
  });
  test("a value from the last message", async () => {
    const steps = [step("remember", { value: "{{ message.count }}", as: "last" }), step("set", { set: [{ field: "before", value: "{{ found.last.value }}" }] })];
    const first = await through(steps, { count: 5 });
    assert.deepEqual(first.out, [{ count: 5 }]);
    const second = await through(steps, { count: 8 }, { memory: first.memory });
    assert.deepEqual(second.out, [{ count: 8, before: 5 }]);
    const without = await through(steps, {}, { memory: first.memory });
    assert.deepEqual([without.out, without.memory], [[{ before: 5 }], {}], "a message without it doesn't wipe it out");
  });
});
