// What may be drawn, which services there are, and what a connection keeps to itself.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, checkService, make, sql } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
// Published ones would go on listening to the devices of the next file.
after(() => sql("delete from flow"));
const step = (kind, settings = {}, id = kind) => ({ id, kind, settings });
const drawing = (steps, wires, start = {}) => ({
  format: 1,
  start: { from: { kind: "everything" }, topics: [], ...start },
  steps,
  wires: wires ?? steps.map(({ id }, i) => ({ from: i ? steps[i - 1].id : "start", to: id })),
});
const check = async (document, as = USER_MANAGER) => {
  const answer = await call("POST", "flows/check", { as, body: { document } });
  assert.equal(answer.status, 201 - (answer.status === 200), answer.text);
  return answer.json;
};
const short = (list) => list.map(({ step, code }) => (step ? `${step} ${code}` : code));
const web = (more = {}) => make("connections", { name: `web ${randomUUID()}`, service: "web", values: { address: "https://example.test/api/" }, signIn: "bearer", secrets: { token: "a-secret-token" }, ...more }, USER_MANAGER);
const mqtt = () => make("connections", { name: `mqtt ${randomUUID()}`, service: "mqtt" }, USER_MANAGER);
const sending = (connection, values = {}, action = "request") => step("send", { connection: connection.id, action, values });

describe("a drawing", () => {
  test("that is ready has no problems", async () => {
    const document = drawing([step("set", { set: [{ field: "name", value: "{{ device.name }}" }] }), sending(await web())]);
    assert.deepEqual(await check(document), { problems: [], warnings: [] });
  });
  test("says for each step what is still missing", async () => {
    const kinds = ["fields", "set", "decode", "code", "condition", "paths", "each", "wait", "pace", "collect", "ask", "remember", "send"];
    const { problems } = await check(drawing(kinds.map((kind) => step(kind))));
    for (const kind of kinds) assert.ok(problems.some((p) => p.step === kind && ["missing", "no_connection"].includes(p.code)), kind);
    for (const p of problems) assert.ok(p.text && !/undefined/.test(p.text), JSON.stringify(p));
  });
  test("odd settings are a problem, never a crash", async () => {
    const odd = [null, 5, "x", [], [null], [[]], {}, { a: null }, "{{", "{{ }}", "{{ x..y }}", [{ value: {}, is: {}, than: [] }]];
    const kinds = ["fields", "set", "decode", "code", "condition", "paths", "each", "changed", "wait", "pace", "collect", "ask", "remember", "log", "send"];
    const names = ["rename", "in", "others", "set", "remove", "field", "as", "to", "parts", "code", "tests", "match", "paths", "take", "list", "keep", "values", "group", "difference", "minutes", "seconds", "count", "per", "connection", "action", "value"];
    for (const value of odd) {
      const steps = kinds.map((kind) => step(kind, Object.fromEntries(names.map((name) => [name, value]))));
      const answer = await call("POST", "flows/check", { as: USER_MANAGER, body: { document: drawing(steps) } });
      assert.ok(answer.status < 300, `${JSON.stringify(value)}: ${answer.text}`);
      for (const p of answer.json.problems) assert.equal(typeof p.text, "string");
    }
  });
  test("a strange text doesn't keep the server busy", async () => {
    const target = sending(await web());
    for (const value of ["{{".repeat(40_000), `{{${" ".repeat(80_000)}`, `{{ ${"a.".repeat(40_000)}a }}`, "{{ a }}".repeat(10_000), `{{ a["${"\\".repeat(30_000)} }}`]) {
      const started = Date.now();
      await call("POST", "flows/check", { as: USER_MANAGER, body: { document: drawing([step("set", { set: [{ field: "a", value }] }), target]) } });
      assert.ok(Date.now() - started < 500, `${value.slice(0, 20)}: ${Date.now() - started} ms`);
    }
  });
  test("wires have to lead somewhere, and never back", async () => {
    const target = sending(await web());
    const wait = (id) => step("wait", { seconds: 5 }, id);
    const said = async (steps, wires) => {
      const { problems, warnings } = await check(drawing(steps, wires));
      return [short(problems), short(warnings)];
    };
    assert.deepEqual(await said([]), [["no_steps"], []]);
    assert.deepEqual(await said([wait("a"), wait("b"), target], [{ from: "start", to: "a" }, { from: "a", to: "b" }, { from: "b", to: "a" }, { from: "b", to: "send" }]), [["a circle", "b circle", "send circle"], []]);
    assert.deepEqual(await said([target], [{ from: "start", to: "send" }, { from: "start", to: "gone" }]), [["wire_end"], []]);
    assert.deepEqual(await said([target], [{ from: "start", to: "send" }, { from: "start", to: "send" }]), [["start wire_twice"], []]);
    assert.deepEqual(await said([wait("a"), target], [{ from: "start", to: "a" }, { from: "a", out: "yes", to: "send" }]), [["a wire_out"], []]);
    assert.deepEqual(await said([wait("a"), target], [{ from: "start", to: "send" }]), [[], ["a not_reached", "a goes_nowhere"]]);
    assert.deepEqual(await said([wait("a")]), [[], ["sends_nothing", "a goes_nowhere"]]);
  });
  test("a step only uses what the steps before it found", async () => {
    const target = sending(await web(), { body: "{{ found.last.value }}" });
    const remember = step("remember", { value: "{{ message.t }}", as: "last" });
    const said = async (steps, wires) => {
      const { problems, warnings } = await check(drawing(steps, wires));
      return [short(problems), short(warnings)];
    };
    assert.deepEqual(await said([remember, target]), [[], []]);
    assert.deepEqual(await said([target, remember], [{ from: "start", to: "send" }, { from: "start", to: "remember" }]), [["send not_there"], ["remember goes_nowhere"]]);
    assert.deepEqual(await said([remember, target], [{ from: "start", to: "remember" }, { from: "start", to: "send" }, { from: "remember", to: "send" }]), [[], ["send not_always_there"]]);
    const collect = (per) => step("collect", { seconds: 60, per });
    const device = sending(await web(), { body: "{{ device.name }}" });
    assert.deepEqual(await said([collect("device"), device]), [[], []]);
    assert.deepEqual(await said([collect("flow"), device]), [["send not_there"], []], "many devices in one");
    assert.deepEqual(await said([sending(await web(), { body: "{{ secrets.token }} {{ message..x }}" })]), [["send no_path", "send no_path"], []]);
  });
  test("two fields with one name are a warning, not a problem", async () => {
    const fields = step("fields", { in: ["payload*"], rename: [{ from: "vwc", to: "vwc" }, { from: "vwc_1", to: "vwc" }] });
    const { problems, warnings } = await check(drawing([fields, sending(await web())]));
    assert.deepEqual([problems, short(warnings)], [[], ["fields shared_name"]]);
    assert.match(warnings[0].text, /"vwc"/);
  });
  test("code with a mistake says on which line, and isn't run", async () => {
    const said = async (code) => (await check(drawing([step("code", { code }), sending(await web())]))).problems.map((p) => [p.code, p.values.line]);
    assert.deepEqual(await said("const a = 1;\nconst = 2;\nreturn a;"), [["code", 2]]);
    assert.deepEqual(await said("throw new Error('only when it runs')"), []);
    assert.deepEqual(await said("return '{{ not a reference }}'"), []);
  });
  test("starts at something that exists, with topics that can be", async () => {
    const site = await make("sites", { name: "S", timezone: "UTC" });
    const target = sending(await web());
    const said = async (start) => short((await check(drawing([target], undefined, start))).problems);
    assert.deepEqual(await said({ from: { kind: "site", id: site.id }, topics: ["Hy/Post/+", "Hy/#", "Hy/Post/Black"] }), []);
    assert.deepEqual(await said({ from: { kind: "site", id: randomUUID() } }), ["start no_start"]);
    assert.deepEqual(await said({ from: { kind: "device" } }), ["start no_start"]);
    assert.deepEqual(await said({ topics: ["Hy/#/x", "a+", ""] }), ["start topic_form", "start topic_form", "start topic_form"]);
  });
  test("can't send to devices, or to itself", async () => {
    const connection = await mqtt();
    const said = async (topic) => short((await check(drawing([sending(connection, { topic }, "publish")]))).problems);
    assert.deepEqual(await said("out/{{ device.identity }}"), []);
    assert.deepEqual(await said("Hy/Config/{{ device.identity }}/Time"), ["send topic_devices"]);
    assert.deepEqual(await said("$aws/things"), ["send topic_devices"]);
    assert.deepEqual(await said("Hy/Post/{{ device.identity }}"), ["send topic_ours"]);
    assert.deepEqual(await said("Hy"), ["send topic_ours"]);
    assert.deepEqual(await said("out/#"), ["send wrong"]);
    assert.deepEqual(await said("a/b/c/d/e/f/g/h/i"), ["send wrong"]);
    assert.deepEqual(await said(""), ["send missing"]);
  });
  test("asks only a service that answers", async () => {
    const ask = (connection, action) => step("ask", { connection: connection.id, action, as: "x", values: {} });
    assert.ok(short((await check(drawing([ask(await mqtt(), "publish"), sending(await web())]))).problems).includes("ask no_action"));
    assert.deepEqual(short((await check(drawing([ask(await web(), "request"), sending(await web())]))).problems), []);
  });
});

describe("a flow", () => {
  const save = (body, as = USER_MANAGER) => call("POST", "flows", { as, body });
  test("can be saved unfinished, and runs only after it is published", async () => {
    const made = await save({ name: "  Draft  " });
    assert.equal(made.status < 300, true, made.text);
    assert.deepEqual([made.json.name, made.json.version ?? null, made.json.enabled, made.json.draft.steps], ["Draft", null, true, []]);
    const refused = await call("POST", `flows/${made.json.id}/publish`, { as: USER_MANAGER, body: {} });
    assert.deepEqual([refused.status, refused.json.message], [400, "This can't run yet. Add a step. Nothing happens with a message yet."]);

    const target = sending(await web());
    const draft = { ...drawing([target]), layout: { send: { x: 5, y: 6, z: 7 }, gone: { x: 1, y: 1 } } };
    const drawn = await call("PUT", `flows/${made.json.id}`, { as: USER_MANAGER, body: { draft } });
    assert.deepEqual(drawn.json.draft.layout, { send: { x: 5, y: 6 } });
    const first = await call("POST", `flows/${made.json.id}/publish`, { as: USER_MANAGER, body: {} });
    assert.ok(first.json.version, first.text);
    await call("PUT", `flows/${made.json.id}`, { as: USER_MANAGER, body: { draft: drawing([step("wait", { seconds: 1 }), target]) } });
    const second = await call("POST", `flows/${made.json.id}/publish`, { as: USER_MANAGER, body: {} });
    const versions = await sql("select id, number, published_by, json_array_length(document->'steps') as steps from flow_version where flow = $1 order by number", [made.json.id]);
    assert.deepEqual(versions.map(({ id: _, ...rest }) => rest), [{ number: 1, published_by: "Role 4", steps: 1 }, { number: 2, published_by: "Role 4", steps: 2 }]);
    assert.equal(second.json.version, versions[1].id);

    const back = await call("POST", `flows/${made.json.id}/publish`, { as: USER_MANAGER, body: { version: versions[0].id } });
    assert.deepEqual([back.json.version, back.json.draft.steps.length], [versions[0].id, 2], "the draft stays");
    assert.equal((await call("POST", `flows/${made.json.id}/publish`, { as: USER_MANAGER, body: { version: randomUUID() } })).status, 400);
    assert.equal((await call("POST", `flows/${randomUUID()}/publish`, { as: USER_MANAGER, body: {} })).status, 404);
  });
  test("keeps the fields of a body in the order somebody wrote them", async () => {
    const body = { zone: 1, a: "{{ message.t }}", station: { z: 1, b: 2 }, id: 3 };
    const { id } = await make("flows", { name: "order", draft: drawing([sending(await web(), { body })]) }, USER_MANAGER);
    const { json: flow } = await call("POST", `flows/${id}/publish`, { as: USER_MANAGER, body: {} });
    const read = async (path) => (await call("GET", path, { as: MANAGER })).json;
    for (const document of [(await read(`flows/${id}`)).draft, (await read(`flowversions/${flow.version}`)).document]) {
      assert.equal(JSON.stringify(document.steps[0].settings.values.body), JSON.stringify(body));
    }
  });
  test("two people who publish at once get two versions", async () => {
    const { id } = (await save({ name: "x", draft: drawing([sending(await web())]) })).json;
    const answers = await Promise.all([1, 2, 3].map(() => call("POST", `flows/${id}/publish`, { as: USER_MANAGER, body: {} })));
    assert.ok(answers.every(({ status }) => status < 300), answers.map(({ text }) => text).join());
    assert.deepEqual((await sql("select number from flow_version where flow = $1 order by 1", [id])).map((v) => v.number), [1, 2, 3]);
  });
  test("has to be a drawing", async () => {
    const good = drawing([step("wait", { seconds: 1 })]);
    const many = (n) => Array.from({ length: n }, (_, i) => step("wait", {}, `s${i}`));
    for (const [what, draft] of Object.entries({
      text: "x", list: [], format: { ...good, format: 2 }, start: { ...good, start: {} }, kind: { ...good, steps: [step("email")] },
      id: { ...good, steps: [step("wait", {}, "A b")] }, reserved: { ...good, steps: [step("wait", {}, "start")] }, twice: { ...good, steps: [step("wait"), step("wait")] },
      settings: { ...good, steps: [{ id: "a", kind: "wait" }] }, wire: { ...good, wires: [{ from: "start" }] }, many: { ...good, steps: many(101) },
      big: { ...good, steps: [step("code", { code: "x".repeat(95_000) })] }, zero: { ...good, steps: [step("code", { code: "\0" })] },
    })) {
      const answer = await save({ name: "x", draft });
      assert.equal(answer.status, 400, `${what}: ${answer.text.slice(0, 200)}`);
    }
    assert.equal((await save({ name: "" })).status, 400);
    assert.equal((await save({ name: "x", version: randomUUID() })).status, 400, "only publishing does that");
    assert.equal((await save({ name: "x" }, MANAGER)).status, 403);
  });
  test("keeps what it needs from being deleted", async () => {
    const site = await make("sites", { name: "S", timezone: "UTC" });
    const connection = await web();
    const { id } = (await save({ name: "Needs both", draft: drawing([sending(connection)], undefined, { from: { kind: "site", id: site.id } }) })).json;
    const gone = (path) => call("DELETE", path, { as: ADMIN });
    assert.deepEqual([(await gone(`sites/${site.id}`)).status, (await gone(`connections/${connection.id}`)).status], [409, 409]);
    await call("POST", `flows/${id}/publish`, { as: USER_MANAGER, body: {} });
    await call("PUT", `flows/${id}`, { as: USER_MANAGER, body: { draft: drawing([]) } });
    assert.match((await gone(`connections/${connection.id}`)).json.message, /Needs both/, "the version that runs still uses it");
    assert.ok((await gone(`flows/${id}`)).status < 300);
    assert.deepEqual([(await gone(`sites/${site.id}`)).status < 300, (await gone(`connections/${connection.id}`)).status < 300], [true, true]);
    assert.deepEqual(await sql("select 1 from flow_version where flow = $1", [id]), []);
  });
});

describe("a service", () => {
  const good = { format: 1, name: "weather", title: "Weather", fields: [{ key: "place" }], signIn: { kind: "headers", fields: [{ key: "x-key" }] }, actions: [{ name: "now", title: "Now", uses: ["ask"], fields: [{ key: "unit" }], request: { method: "GET", url: "https://weather.example/v1/{{ connection.place }}", query: { unit: "{{ step.unit }}" } } }] };
  const change = (values, action) => checkService({ ...good, ...values, ...(action && { actions: [{ ...good.actions[0], ...action }] }) });
  test("is a file that says what is wrong with it", async () => {
    assert.deepEqual(await checkService(good), { fine: true });
    const request = good.actions[0].request;
    for (const [values, action, reason] of [
      [{ format: 2 }, undefined, /newer/],
      [{ name: "The Weather" }, undefined, /can't be a name/],
      [{ colour: "red" }, undefined, /no "colour"/],
      [{ actions: [] }, undefined, /needs an action/],
      [{ signIn: { kind: "magic" } }, undefined, /can't sign in with "magic"/],
      [{ fields: [{ key: "a", kind: "secret" }] }, undefined, /belongs to signing in/],
      [{}, { fields: [{ key: "a", kind: "secret" }] }, /belongs to signing in/],
      [{}, { fields: [{ key: "a", kind: "choice" }] }, /no choices/],
      [{}, { request: undefined }, /needs a "request"/],
      [{}, { request: { ...request, url: "https://{{ step.unit }}/x" } }, /starts with https/],
      [{}, { request: { ...request, url: "https://weather.example" } }, /starts with https/],
      [{}, { request: { ...request, url: "http://weather.example/" } }, /starts with https/],
      [{}, { request: { ...request, url: "{{ connection.place }}/x" } }, /starts with https/],
      [{}, { request: { ...request, body: "{{ secrets.x-key }}" } }, /isn't there/],
      [{}, { request: { ...request, body: "{{ step.other }}" } }, /isn't there/],
      [{}, { limits: { tries: 0 } }, /above 0/],
    ]) assert.match((await change(values, action)).reason ?? "nothing", reason, JSON.stringify([values, action]));
  });
  test("others fit in the same format: a sheet, a time series and a database", async () => {
    // The ones people want next. What they need has a place, so the format can stay.
    const sheet = { format: 1, name: "sheets", title: "Google Sheets", fields: [{ key: "file" }], signIn: { kind: "bearer" }, actions: [{ name: "add-row", title: "Add a row", fields: [{ key: "sheet" }, { key: "cells", kind: "json" }], request: { method: "POST", url: "https://sheets.googleapis.com/v4/spreadsheets/{{ connection.file }}/values/{{ step.sheet }}:append", query: { valueInputOption: "USER_ENTERED" }, body: { values: ["{{ step.cells }}"] } }, limits: { perSecond: 1 } }] };
    const influx = { format: 1, name: "influx", title: "InfluxDB", fields: [{ key: "address", kind: "address" }, { key: "org" }, { key: "bucket" }], signIn: { kind: "headers", fields: [{ key: "Authorization", hint: "Token …" }] }, actions: [{ name: "write", title: "Write", fields: [{ key: "lines" }], request: { method: "POST", url: "{{ connection.address }}/api/v2/write", query: { org: "{{ connection.org }}", bucket: "{{ connection.bucket }}" }, body: "{{ step.lines }}", as: "text" } }] };
    for (const service of [sheet, influx]) assert.deepEqual(await checkService(service), { fine: true });
    const services = (await call("GET", "connections/services", { as: MANAGER })).json;
    assert.deepEqual(services.map(({ name }) => name), ["mqtt", "notebook", "parabl", "web"], "notebook came from a package, as a database would");
  });
});

describe("a connection", () => {
  const save = (body, as = USER_MANAGER) => call("POST", "connections", { as, body: { name: `c ${randomUUID()}`, ...body } });
  const stored = async (id) => (await sql(`select secrets::text as secrets, "values", inside from connection where id = $1`, [id]))[0];
  const signs = { service: "web", values: { address: "https://example.test/api/" }, signIn: "basic", secrets: { user: "sam", password: "very-secret" } };

  test("never gives back what signs in, to anybody", async () => {
    const made = await save(signs);
    assert.deepEqual([made.json.secrets, made.json.values.address], [["user", "password"], "https://example.test/api"], made.text);
    const row = await stored(made.json.id);
    assert.doesNotMatch(row.secrets, /very-secret|sam/, "encrypted");
    const { id } = made.json;
    for (const answer of [
      await call("GET", `connections/${id}`, { as: ADMIN }),
      await call("GET", "connections", { as: ADMIN }),
      await call("PUT", `connections/${id}`, { as: ADMIN, body: { name: `n ${id}` } }),
      await call("PUT", "connections", { as: ADMIN, body: { query: { id }, update: { name: `m ${id}` } } }),
      await call("POST", "connections/seek", { as: ADMIN, body: { criteria: { id }, initialValues: { name: `s ${id}`, ...signs } } }),
    ]) {
      assert.ok(answer.status < 300, answer.text);
      assert.doesNotMatch(answer.text, /very-secret|"iv"|[\da-f]{22}"/, answer.text.slice(0, 300));
    }
    for (const query of [{ where: { secrets: { like: "%a%" } } }, { sort: "secrets ASC" }]) assert.equal((await call("GET", "connections", { as: ADMIN, query })).status, 403);
    for (const path of ["connections/stream", "connections/stream-batch/5"]) assert.equal((await call("GET", path, { as: ADMIN })).status, 403);
    assert.equal((await call("GET", "connections", { as: VISITOR })).status, 403);
  });
  test("can't carry what signs in to another address", async () => {
    const { id } = (await save(signs)).json;
    const change = (body) => call("PUT", `connections/${id}`, { as: USER_MANAGER, body });
    const before = (await stored(id)).secrets;
    const moved = await change({ values: { address: "https://else.test" } });
    assert.deepEqual([moved.status, moved.json.message], [400, "The address is another one, so enter what signs in there again"]);
    assert.equal((await change({ values: { address: "https://else.test" }, secrets: { user: "sam" } })).status, 400, "only a part of it");
    assert.equal((await change({ values: { address: "http://example.test/api" } })).status, 400, "not without https either");
    assert.equal((await stored(id)).secrets, before);
    assert.ok((await change({ values: { address: "https://example.test/other" } })).status < 300, "the same place");
    assert.equal((await stored(id)).secrets, before);
    assert.ok((await change({ secrets: { password: "a-new-one" } })).status < 300, "one of them is new");
    assert.ok((await change({ values: { address: "https://else.test" }, secrets: { user: "sam", password: "other" } })).status < 300);
    assert.notEqual((await stored(id)).secrets, before);
    assert.deepEqual((await change({ signIn: "none" })).json.secrets, []);
    assert.equal((await change({ service: "parabl" })).status, 400);
  });
  test("asks for what its service needs", async () => {
    for (const [body, reason] of [
      [{ service: "fax" }, /no such service/],
      [{ service: "web" }, /Address is missing/],
      [{ ...signs, values: { address: "ftp://x" } }, /starts with https/],
      [{ ...signs, values: { address: "https://a:b@x.test" } }, /no user/],
      [{ ...signs, values: { address: "https://x.test/?key=1" } }, /question mark/],
      [{ ...signs, values: { ...signs.values, more: 1 } }, /no "more"/],
      [{ ...signs, secrets: { user: "sam" } }, /Password is missing/],
      [{ ...signs, signIn: "magic" }, /another way/],
      [{ service: "parabl" }, /Authentication key is missing/],
      [{ service: "parabl", secrets: { authentication: "a", secret: "b\nX: y" } }, /can't be sent/],
      [{ ...signs, signIn: "headers", secrets: {} }, /Add a header/],
      [{ ...signs, signIn: "headers", secrets: { "a b": "c" } }, /name of a header/],
      [{ ...signs, name: "" }, /name is missing/],
    ]) {
      const answer = await save(body);
      assert.equal(answer.status, 400, answer.text);
      assert.match(answer.json.message, reason);
    }
    assert.ok((await save({ service: "parabl", secrets: { authentication: "a1", secret: "b2" } })).status < 300);
    assert.ok((await save({ ...signs, signIn: "headers", secrets: { "X-Key": "c" } })).status < 300);
    assert.equal((await save(signs, MANAGER)).status, 403);
    const { name } = (await save(signs)).json;
    assert.equal((await save({ ...signs, name: name.toUpperCase() })).status, 409);
  });
  test("only an admin lets it inside the network of the server", async () => {
    const { id } = (await save(signs)).json;
    const allow = (as, addresses) => call("PUT", `connections/${id}/inside`, { as, body: { addresses } });
    assert.equal((await allow(USER_MANAGER, ["10.0.0.5"])).status, 403);
    assert.equal((await call("PUT", `connections/${id}`, { as: ADMIN, body: { inside: ["10.0.0.5"] } })).status, 400);
    assert.deepEqual((await allow(ADMIN, ["10.0.0.5:1880", "Node-RED", "127.1"])).json.inside, ["10.0.0.5:1880", "node-red", "127.0.0.1"]);
    for (const wrong of ["x", ["a/b"], ["http://a"], ["a@b"], [""], [5]]) assert.equal((await allow(ADMIN, wrong)).status, 400, JSON.stringify(wrong));
  });
});
