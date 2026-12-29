// A message on its whole way: from a device, through a published flow, to where it goes.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROLE, call, createDevice, deviceMessage, forgetOld, lookEverywhere, make, session, slowMemory, sql, stack, takeCalls, until } from "./support/api.mjs";

const { MANAGER, USER_MANAGER, ADMIN } = ROLE;

// ---------- somebody else's system
const got = [];
/** What it answers by path. Without one, everything is fine. */
const answers = {};
let address;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { method, headers, url } = req;
  got.push({ method, url, headers, body: headers["content-type"]?.includes("json") ? JSON.parse(body) : body, at: Date.now() });
  const answer = answers[url.split("?")[0]];
  const { status = 200, text = '{"ok":true}', headers: more = {}, wait = 0 } = (typeof answer === "function" ? answer() : answer) ?? {};
  await new Promise((resolve) => setTimeout(resolve, wait));
  res.writeHead(status, more).end(text);
});
before(() => new Promise((resolve) => server.listen(0, "127.0.0.1", () => ((address = `http://127.0.0.1:${server.address().port}`), resolve()))));
after(() => (server.closeAllConnections(), server.close()));
const at = (path) => got.filter(({ url }) => url.split("?")[0] === path);

// ---------- making things
const step = (kind, settings = {}, id = kind) => ({ id, kind, settings });
const web = async (more = {}, inside = [new URL(address).host]) => {
  const connection = await make("connections", { name: `web ${randomUUID()}`, service: "web", values: { address }, ...more }, USER_MANAGER);
  if (inside) await call("PUT", `connections/${connection.id}/inside`, { as: ADMIN, body: { addresses: inside } });
  return connection;
};
const to = (connection, path, values = {}, id = "send") => step("send", { connection: connection.id, action: "request", values: { path, ...values } }, id);
const inRow = (steps) => steps.map(({ id }, i) => ({ from: i ? steps[i - 1].id : "start", to: id }));
const draw = (steps, { from = { kind: "everything" }, topics = [], wires } = {}) => ({ format: 1, start: { from, topics }, steps, wires: wires ?? inRow(steps) });
const made = [];
const publish = async (steps, start) => {
  const flow = await make("flows", { name: `f ${randomUUID()}`, draft: draw(steps, start) }, USER_MANAGER);
  made.push(flow.id);
  const answer = await call("POST", `flows/${flow.id}/publish`, { as: USER_MANAGER, body: {} });
  assert.ok(answer.status < 300, answer.text);
  return answer.json;
};
/** Each test has its own flows, and no other listens in. */
const alone = (name, run) =>
  test(name, async () => {
    try {
      await run();
    } finally {
      for (const id of made.splice(0)) await call("DELETE", `flows/${id}`, { as: USER_MANAGER });
    }
  });
const one = async (values) => ({ kind: "device", id: (await createDevice(values)).id });
const say = (device, content = { payload: { t: 1 } }, topic = `Hy/Post/Reading/${device.identity}`) =>
  deviceMessage(topic, typeof content === "string" ? content : JSON.stringify({ device: device.identity, ...content }));
const deviceOf = async ({ id }) => (await sql("select id, identity, name from device where id = $1", [id]))[0];
const runs = (flow) => sql("select * from flow_run where flow = $1 order by place", [flow.id]);
const deliveries = (flow) => sql("select * from flow_delivery where flow = $1 order by place", [flow.id]);
const quiet = (flow) =>
  until("the flow is quiet", async () => {
    const [{ n }] = await sql("select (select count(*) from flow_run where flow = $1 and finished_at is null and due_at <= now()) + (select count(*) from flow_run where flow = $1 and state = 'working' and finished_at is null) + (select count(*) from flow_delivery where flow = $1 and finished_at is null and (due_at <= now() or state = 'working')) as n", [flow.id]);
    return Number(n) === 0;
  });
/** Time goes by. */
const later = async (flow, seconds) => {
  for (const table of ["flow_run", "flow_delivery"]) await sql(`update ${table} set due_at = due_at - make_interval(secs => $2) where flow = $1 and finished_at is null and state = 'waiting'`, [flow.id, seconds]);
  await lookEverywhere();
  await quiet(flow);
};

describe("on the way", () => {
  alone("a message arrives changed, signed and once", async () => {
    const connection = await web({ signIn: "headers", secrets: { Authentication: "key-one", "X-Secret": "key-two" } });
    const from = await one({ name: "River 1" });
    const device = await deviceOf(from);
    const flow = await publish([step("fields", { in: ["payload*"], rename: [{ from: "t", to: "temperature" }] }), to(connection, "/in/{{ device.name }}?from={{ received.topic }}", { headers: { "x-more": "{{ device.identity }}", Authentication: "mine" } })], { from });
    await say(device, { payload: { t: 21.5, h: 40 }, date: "x" });
    await quiet(flow);
    const [request, ...more] = at("/in/River%201");
    assert.deepEqual([more, request.method, request.body], [[], "POST", { device: device.identity, payload: { temperature: 21.5, h: 40 }, date: "x" }]);
    assert.equal(new URL(request.url, address).searchParams.get("from"), `Hy/Post/Reading/${device.identity}`);
    assert.deepEqual([request.headers.authentication, request.headers["x-secret"], request.headers["x-more"], request.headers["content-type"]], ["key-one", "key-two", device.identity, "application/json"], "a step can't write over what signs in");
    const [run] = await runs(flow);
    assert.deepEqual([run.state, run.wires, run.problems], ["done", { "start>fields": 1, "fields>send": 1 }, []]);
    const [delivery] = await deliveries(flow);
    assert.deepEqual([delivery.state, delivery.tries, delivery.problem], ["delivered", 1, null]);
    assert.doesNotMatch(JSON.stringify([run, delivery]), /key-one|key-two/);
  });

  alone("each start hears its own devices and topics", async () => {
    const connection = await web();
    const [north, south] = [await make("sites", { name: "N", timezone: "UTC" }), await make("sites", { name: "S", timezone: "UTC" })];
    const profile = await make("deviceprofiles", { name: `p ${randomUUID()}`, mqttTopics: [], schema: {}, script: "x" }).catch(() => null);
    const level = await make("sensors", { name: `s ${randomUUID()}`, identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "analog", max: 0, meta: {} });
    const [a, b] = [await createDevice({ site: north.id, ...(profile && { profile: profile.id }) }), await createDevice({ site: south.id })];
    await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, 'x:0', now(), now())", [b.id, level.id]);
    const listen = (name, start) => publish([to(connection, `/by/${name}`)], start);
    const flows = [
      await listen("all", {}), await listen("north", { from: { kind: "site", id: north.id } }), await listen("level", { from: { kind: "sensor", id: level.id } }),
      await listen("a", { from: { kind: "device", id: a.id } }), await listen("special", { topics: ["Hy/Post/Special/+", "Hy/Post/Heartbeat/#"] }), await listen("off", {}),
      ...(profile ? [await listen("profile", { from: { kind: "profile", id: profile.id } })] : []),
    ];
    await call("PUT", `flows/${flows[5].id}`, { as: USER_MANAGER, body: { enabled: false } });
    const heard = async (device, topic) => {
      got.length = 0;
      await say(device, undefined, topic);
      await Promise.all(flows.filter((_, i) => i !== 5).map(quiet));
      return got.map(({ url }) => url.slice(4)).sort();
    };
    assert.deepEqual(await heard(a), ["a", "all", "north", ...(profile ? ["profile"] : [])]);
    assert.deepEqual(await heard(b), ["all", "level"]);
    assert.ok((await heard(b, `Hy/Post/Special/${b.identity}`)).includes("special"));
    assert.deepEqual(await heard(b, `Hy/Post/Heartbeat/${b.identity}`), ["special"], "about the device itself, only when somebody asks for it");
    assert.deepEqual(await heard(b, `Hy/Post/Maintain/${b.identity}`), [], "nobody should act on it");
    assert.deepEqual(await heard(b, `Hy/Config/${b.identity}/Time`), [], "from us");
  });

  alone("a highlight finds the value in any device", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const sensor = await make("sensors", { name: `s ${randomUUID()}`, identity: `s_${randomUUID().slice(0, 8)}`, sensorType: "analog", max: 0, meta: {} });
    await sql("insert into device_sensor (device, sensor, key, created_at, updated_at) values ($1, $2, 'x:1', now(), now())", [device.id, sensor.id]);
    const highlight = await make("highlights", { name: `Level ${randomUUID()}`, unit: "m", sources: [{ sensor: sensor.id, key: "dist", scale: 0.01, noReading: [-9999] }] });
    const flow = await publish([step("set", { set: [{ field: "level", value: `{{ highlight.${highlight.id} }}` }] }), to(connection, "/meaning", { body: { level: "{{ message.level }}", all: "{{ message.payload }}" } })], { from });
    await say(device, { payload: { dist_1: 250 } });
    await say(device, { payload: { dist_1: -9999 } });
    await quiet(flow);
    assert.deepEqual(at("/meaning").map(({ body }) => body), [{ level: 2.5, all: { dist_1: 250 } }, { level: null, all: { dist_1: -9999 } }]);
  });

  alone("a published flow stays as it is while somebody draws", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([to(connection, "/version/1")], { from });
    await call("PUT", `flows/${flow.id}`, { as: USER_MANAGER, body: { draft: draw([to(connection, "/version/2")], { from }) } });
    await say(device);
    await quiet(flow);
    await call("POST", `flows/${flow.id}/publish`, { as: USER_MANAGER, body: {} });
    await say(device);
    await quiet(flow);
    await call("POST", `flows/${flow.id}/publish`, { as: USER_MANAGER, body: { version: flow.version } });
    await say(device);
    await quiet(flow);
    assert.deepEqual(got.filter(({ url }) => url.startsWith("/version")).map(({ url }) => url), ["/version/1", "/version/2", "/version/1"]);
  });

  alone("odd messages: a zero character, a list, and text in the place of a message", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([to(connection, "/odd")], { from });
    for (const message of [`{"a":"\\u0000"}`, "[1,2]", device.identity]) await say(device, message, `Hy/Post/Reading/${device.identity}`);
    await quiet(flow);
    assert.deepEqual(at("/odd").map(({ body }) => JSON.stringify(body)), ['{"a":"\\u0000"}', "[1,2]", `"${device.identity}"`]);
    assert.ok((await runs(flow)).every(({ state }) => state === "done"));
  });

  alone("to the message broker, and to a package", async () => {
    const mqtt = await make("connections", { name: `m ${randomUUID()}`, service: "mqtt" }, USER_MANAGER);
    const notebook = await make("connections", { name: `n ${randomUUID()}`, service: "notebook", values: { book: "blue" }, secrets: { pen: "ink-secret" } }, USER_MANAGER);
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([
      step("ask", { connection: notebook.id, action: "write", values: { line: "{{ message.payload.t }}" }, as: "page" }),
      step("send", { connection: mqtt.id, action: "publish", values: { topic: "out/{{ device.identity }}", message: { page: "{{ found.page.page }}" } } }),
    ], { from });
    await takeCalls();
    await say(device);
    await quiet(flow);
    const calls = await takeCalls();
    assert.deepEqual(calls.filter(({ what }) => what === "published").map(({ detail }) => detail), [{ topic: `out/${device.identity}`, message: '{"page":7}', options: { qos: 1 } }]);
    const { detail } = calls.find(({ what }) => what === "written");
    assert.deepEqual([detail.connection, detail.secrets, detail.step, detail.message.payload], [{ book: "blue" }, { pen: "ink-secret" }, { line: 1 }, { t: 1 }]);
    const broken = await publish([step("send", { connection: notebook.id, action: "write", values: { line: "broken" } })], { from });
    await say(device);
    await quiet(broken);
    assert.equal((await deliveries(broken))[0].problem, "The pen ••• is broken");
    const devices = await publish([step("send", { connection: mqtt.id, action: "publish", values: { topic: "{{ message.where }}", message: "x" } })], { from });
    await takeCalls();
    for (const where of [`Hy/Config/${device.identity}/Time`, `Hy/Post/Reading/${device.identity}`, "a/#", ""]) await say(device, { where });
    await quiet(devices);
    assert.deepEqual((await takeCalls()).filter(({ what, detail }) => what === "published" && detail.message === "x"), []);
    assert.equal((await deliveries(devices)).filter(({ state }) => state === "failed").length, 3, "the empty one stops at the step");
  });
});

describe("when it doesn't arrive", () => {
  alone("each destination is tried again by itself", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    answers["/bad"] = { status: 503, text: "busy" };
    const flow = await publish([to(connection, "/good", {}, "good"), to(connection, "/bad", {}, "bad")], { from, wires: [{ from: "start", to: "good" }, { from: "start", to: "bad" }] });
    await say(device);
    await quiet(flow);
    const states = async () => Object.fromEntries((await deliveries(flow)).map((d) => [d.step, [d.state, d.tries, d.problem]]));
    assert.deepEqual(await states(), { good: ["delivered", 1, null], bad: ["waiting", 1, "503 Service Unavailable: busy"] });
    await later(flow, 11);
    assert.deepEqual((await states()).bad.slice(0, 2), ["waiting", 2]);
    delete answers["/bad"];
    await later(flow, 61);
    assert.deepEqual(await states(), { good: ["delivered", 1, null], bad: ["delivered", 3, null] });
    assert.deepEqual([at("/good").length, at("/bad").length], [1, 3]);
  });

  alone("it stays on the list in the end, and can be sent again", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    answers["/down"] = { status: 500 };
    const flow = await publish([to(connection, "/down")], { from });
    await say(device);
    await quiet(flow);
    for (const pause of [11, 61, 301, 1801]) await later(flow, pause);
    const [lost] = await deliveries(flow);
    assert.deepEqual([lost.state, lost.tries, at("/down").length], ["failed", 5, 5]);
    await later(flow, 100_000);
    assert.equal(at("/down").length, 5, "that was all");
    delete answers["/down"];
    const again = (as) => call("POST", `flowdeliveries/${lost.id}/again`, { as });
    assert.equal((await again(MANAGER)).status, 403);
    assert.ok((await again(USER_MANAGER)).status < 300);
    await quiet(flow);
    assert.deepEqual([(await deliveries(flow))[0].state, at("/down").length], ["delivered", 6]);
    assert.equal((await again(USER_MANAGER)).status, 404, "it has arrived");
  });

  alone("a refusal isn't repeated, and a request to wait is followed", async () => {
    const connection = await web({ signIn: "bearer", secrets: { token: "token-in-the-answer" } });
    const from = await one();
    const device = await deviceOf(from);
    Object.assign(answers, { "/refuses": { status: 401, text: "Not with token-in-the-answer" }, "/moved": { status: 302, headers: { location: `${address}/elsewhere` } }, "/slowly": { status: 429, headers: { "retry-after": "100" } } });
    const all = ["refuses", "moved", "slowly"].map((id) => to(connection, `/${id}`, {}, id));
    const flow = await publish(all, { from, wires: all.map(({ id }) => ({ from: "start", to: id })) });
    await say(device);
    await quiet(flow);
    const found = Object.fromEntries((await deliveries(flow)).map((d) => [d.step, d]));
    assert.deepEqual([found.refuses.state, found.refuses.tries, found.refuses.problem], ["failed", 1, "401 Unauthorized: Not with •••"]);
    assert.deepEqual([found.moved.state, at("/elsewhere").length], ["failed", 0]);
    assert.equal(found.slowly.state, "waiting");
    const pause = (new Date(found.slowly.due_at) - Date.now()) / 1000;
    assert.ok(pause > 80 && pause <= 100, `${pause}`);
  });

  alone("inside the network of the server only where an admin allows it", async () => {
    const from = await one();
    const device = await deviceOf(from);
    const { port } = new URL(address);
    const reached = async (values, inside) => {
      got.length = 0;
      const flow = await publish([to(await web({ values }, inside), "/inside")], { from });
      await say(device);
      await quiet(flow);
      const [{ state, problem, tries }] = await deliveries(flow);
      await call("PUT", `flows/${flow.id}`, { as: USER_MANAGER, body: { enabled: false } });
      return [state, tries, got.length, problem?.replace(/ is inside.*/, "")];
    };
    assert.deepEqual(await reached({ address }, null), ["failed", 1, 0, "127.0.0.1"]);
    assert.deepEqual(await reached({ address: `http://localhost:${port}` }, null), ["failed", 1, 0, "localhost"], "also behind a name");
    assert.deepEqual(await reached({ address: `http://2130706433:${port}` }, null), ["failed", 1, 0, "127.0.0.1"], "however it is written");
    assert.deepEqual(await reached({ address: `http://[::ffff:127.0.0.1]:${port}` }, null), ["failed", 1, 0, "::ffff:7f00:1"]);
    assert.deepEqual(await reached({ address }, ["127.0.0.1:1"]), ["failed", 1, 0, "127.0.0.1"], "another port");
    assert.deepEqual(await reached({ address: `http://localhost:${port}` }, [`localhost:${port}`]), ["delivered", 1, 1, undefined]);
  });

  alone("a message can't lead what signs in to another host", async () => {
    const connection = await web({ values: { address: "https://good.test" }, signIn: "bearer", secrets: { token: "for-good-only" } }, null);
    const from = await one();
    const device = await deviceOf(from);
    const outcome = async (path, message, change = (text) => text) => {
      const flow = await publish([to(connection, path)], { from });
      // As if it got past the checks of a drawing.
      const [{ document }] = await sql("select document from flow_version where id = $1", [flow.version]);
      await sql("update flow_version set document = $2 where id = $1", [flow.version, change(JSON.stringify(document))]);
      await say(device, message);
      await quiet(flow);
      const [{ problem }] = await deliveries(flow);
      await call("PUT", `flows/${flow.id}`, { as: USER_MANAGER, body: { enabled: false } });
      return problem;
    };
    assert.match(await outcome("/{{ message.p }}", { p: "../..//evil.test/@x" }), /ENOTFOUND good\.test|EAI_AGAIN good\.test/, "it stays there");
    for (const path of ["@evil.test/", ".evil.test/", ":8443/"]) {
      assert.equal(await outcome("/x", {}, (text) => text.replace('"/x"', JSON.stringify(path))), "The path leads to another address than the connection has", path);
      const { json } = await call("POST", "flows/check", { as: USER_MANAGER, body: { document: draw([to(connection, path)]) } });
      assert.deepEqual(json.problems.map(({ code }) => code), ["wrong"]);
    }
  });

  alone("a connection that is gone, and a step that fails, are told", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const code = step("code", { code: "if (message.payload.t > 5) throw new Error('too warm');\nreturn message;" });
    const flow = await publish([code, to(connection, "/told")], { from });
    await say(device, { payload: { t: 6 } });
    await say(device, { payload: { t: 1 } });
    await quiet(flow);
    const [first, second] = await runs(flow);
    assert.deepEqual([first.state, first.problems.map(({ step, text }) => [step, text]), second.state, at("/told").length], ["failed", [["code", "Line 1: Error: too warm"]], "done", 1]);
    await sql("delete from connection where id = $1", [connection.id]);
    await say(device);
    await quiet(flow);
    assert.deepEqual((await runs(flow))[2].problems.map(({ step, code }) => [step, code]), [["send", "gone"]]);
  });
});

describe("in order", () => {
  alone("a device's messages go one by one, and devices don't wait for each other", async () => {
    const connection = await web();
    const site = await make("sites", { name: "S", timezone: "UTC" });
    const devices = await Promise.all([1, 2, 3].map(() => createDevice({ site: site.id })));
    let open = 0;
    let most = 0;
    answers["/order"] = () => {
      most = Math.max(most, ++open);
      setTimeout(() => open--, 20);
      return { wait: 20 };
    };
    const flow = await publish([step("remember", { value: "{{ message.n }}", as: "last" }), to(connection, "/order", { body: { d: "{{ message.device }}", n: "{{ message.n }}", last: "{{ found.last.value }}" } })], { from: { kind: "site", id: site.id } });
    for (let n = 1; n <= 12; n++) await Promise.all(devices.map((device) => say(device, { n })));
    await quiet(flow);
    delete answers["/order"];
    for (const { identity } of devices) {
      const mine = at("/order").map(({ body }) => body).filter(({ d }) => d === identity);
      assert.deepEqual(mine.map(({ n }) => n), Array.from({ length: 12 }, (_, i) => i + 1));
      assert.deepEqual(mine.map(({ last }) => last ?? 0), Array.from({ length: 12 }, (_, i) => i), "each knows the one before it");
    }
    assert.ok(most > 1 && most <= 3, `${most} at once`);
  });

  alone("the next one waits until the one before it is remembered", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("remember", { value: "{{ message.n }}", as: "last" }), to(connection, "/slow", { body: { last: "{{ found.last.value }}" } })], { from });
    await slowMemory(400);
    try {
      await say(device, { n: 1 });
      await until("the first has been through all steps", async () => (await runs(flow))[0]?.state === "done");
      await say(device, { n: 2 });
      await until("the second is through", () => at("/slow").length === 2);
    } finally {
      await slowMemory(0);
    }
    await quiet(flow);
    assert.deepEqual(at("/slow").map(({ body }) => body), [{}, { last: 1 }]);
  });

  alone("one that failed doesn't hold up the next", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    let first = true;
    answers["/holds"] = () => (first ? ((first = false), { status: 500 }) : {});
    const flow = await publish([to(connection, "/holds", { body: "{{ message.n }}" })], { from });
    for (const n of [1, 2, 3]) await say(device, { n });
    await quiet(flow);
    assert.deepEqual((await deliveries(flow)).map(({ state }) => state), ["waiting", "delivered", "delivered"]);
    await later(flow, 11);
    assert.deepEqual(at("/holds").map(({ body }) => body), [1, 2, 3, 1]);
  });

  alone("a service with a limit gets no more than that in a second", async () => {
    const notebook = await make("connections", { name: `n ${randomUUID()}`, service: "notebook", values: { book: "b" }, secrets: { pen: "p" } }, USER_MANAGER);
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("send", { connection: notebook.id, action: "jot", values: { line: "{{ message.n }}" } })], { from });
    await takeCalls();
    for (let n = 1; n <= 7; n++) await say(device, { n });
    await quiet(flow);
    const jotted = (await takeCalls()).filter(({ what }) => what === "jotted").map(({ detail }) => detail);
    assert.deepEqual(jotted.map(({ line }) => line), [1, 2, 3, 4, 5, 6, 7]);
    const perSecond = Object.values(Object.groupBy(jotted, ({ at }) => Math.floor(at / 1000))).map(({ length }) => length);
    assert.ok(Math.max(...perSecond) <= 3, `${perSecond}`);
  });
});

describe("waiting", () => {
  alone("goes on after its time, also when it started long ago", async () => {
    const connection = await web();
    const from = await one({ name: "Waits" });
    const device = await deviceOf(from);
    const flow = await publish([step("remember", { value: 1, as: "x" }), step("wait", { seconds: 600 }), to(connection, "/waited", { body: { t: "{{ message.payload.t }}", name: "{{ device.name }}", topic: "{{ received.topic }}", x: "{{ found.x }}" } })], { from });
    await say(device);
    await quiet(flow);
    assert.equal(at("/waited").length, 0);
    await later(flow, 599);
    assert.equal(at("/waited").length, 0);
    await later(flow, 2);
    assert.deepEqual(at("/waited").map(({ body }) => body), [{ t: 1, name: "Waits", topic: `Hy/Post/Reading/${device.identity}`, x: null }]);
  });

  alone("at a pace, in order, or without what comes too fast", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const paced = await publish([step("pace", { seconds: 60 }), to(connection, "/paced", { body: "{{ message.n }}" })], { from });
    const dropped = await publish([step("pace", { seconds: 60, others: "drop", per: "flow" }), to(connection, "/dropped", { body: "{{ message.n }}" })], { from });
    for (const n of [1, 2, 3]) await say(device, { n });
    await Promise.all([quiet(paced), quiet(dropped)]);
    const seen = (path) => at(path).map(({ body }) => body);
    assert.deepEqual([seen("/paced"), seen("/dropped")], [[1], [1]]);
    await later(paced, 61);
    assert.deepEqual(seen("/paced"), [1, 2]);
    await later(paced, 61);
    assert.deepEqual(seen("/paced"), [1, 2, 3]);
    await sql("update flow_run set due_at = due_at - interval '61 seconds' where flow = $1", [dropped.id]);
    await say(device, { n: 4 });
    await quiet(dropped);
    assert.deepEqual(seen("/dropped"), [1, 4]);
  });

  alone("the pace counts from when the last one went, not from when its work ends", async () => {
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("pace", { seconds: 60, per: "flow" }), to(await web(), "/pace")], { from });
    await say(device);
    await quiet(flow);
    // Somebody is still at it, and has it for two minutes.
    await sql("update flow_run set state = 'working', finished_at = null, due_at = now() + interval '2 minutes' where flow = $1 and step = 'pace'", [flow.id]);
    await say(device);
    const waits = () => sql("select extract(epoch from due_at - now())::float as seconds from flow_run where flow = $1 and step = 'pace' and state = 'waiting'", [flow.id]);
    const [{ seconds }] = await until("the next one waits", async () => ((await waits()).length ? waits() : undefined));
    assert.ok(seconds > 50 && seconds <= 60, `${seconds}`);
  });

  alone("collects by number or by time, for one device or for all", async () => {
    const connection = await web();
    const site = await make("sites", { name: "S", timezone: "UTC" });
    const from = { kind: "site", id: site.id };
    const [a, b] = [await createDevice({ site: site.id }), await createDevice({ site: site.id })];
    const single = await publish([step("collect", { seconds: 300, count: 3 }), to(connection, "/single")], { from });
    const all = await publish([step("collect", { seconds: 300, per: "flow" }), to(connection, "/all")], { from });
    for (const n of [1, 2, 3, 4]) await say(a, { n });
    await say(b, { n: 9 });
    await Promise.all([quiet(single), quiet(all)]);
    const seen = (path) => at(path).map(({ body }) => body.map(({ n }) => n));
    assert.deepEqual([seen("/single"), seen("/all")], [[[1, 2, 3]], []]);
    await later(single, 301);
    await later(all, 301);
    assert.deepEqual(seen("/single").slice(1).sort((x, y) => x[0] - y[0]), [[4], [9]]);
    assert.deepEqual(seen("/all"), [[1, 2, 3, 4, 9]]);
    assert.ok((await runs(all)).every(({ state, finished_at }) => state === "done" && finished_at), "nobody is left behind");
    await say(a, { n: 5 });
    await quiet(single);
    assert.equal(seen("/single").length, 3, "a new one starts");
  });

  alone("off holds everything, and on goes on with it", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("wait", { seconds: 60 }), to(connection, "/paused", { body: "{{ message.n }}" })], { from });
    await say(device, { n: 1 });
    await quiet(flow);
    await call("PUT", `flows/${flow.id}`, { as: USER_MANAGER, body: { enabled: false } });
    await say(device, { n: 2 });
    await sql("update flow_run set due_at = now() where flow = $1 and step = 'wait'", [flow.id]);
    await lookEverywhere();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(at("/paused").length, 0);
    await call("PUT", `flows/${flow.id}`, { as: USER_MANAGER, body: { enabled: true } });
    await lookEverywhere();
    await quiet(flow);
    assert.deepEqual(at("/paused").map(({ body }) => body), [1]);
  });
});

describe("when Hyphen stops in the middle", () => {
  alone("another copy takes over what was under way", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("changed", { values: ["{{ message.n }}"] }), to(connection, "/taken", { body: "{{ message.n }}" })], { from });
    const [{ version }] = await sql("select version from flow where id = $1", [flow.id]);
    const put = (state, due, tries, n) => sql("insert into flow_run (flow, version, line, device, content, state, due_at, tries, created_at, updated_at) values ($1, $2, $3::text, $3::uuid, $4, $5, now() + $6::interval, $7, now(), now()) returning id", [flow.id, version, device.id, JSON.stringify({ message: { n } }), state, due, tries]);
    await put("working", "1 minute", 1, 1);
    await put("waiting", "0 seconds", 0, 2);
    await lookEverywhere();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(at("/taken").length, 0, "somebody is at it");
    await sql("update flow_run set due_at = now() where flow = $1", [flow.id]);
    await lookEverywhere();
    await quiet(flow);
    assert.deepEqual(at("/taken").map(({ body }) => body), [1, 2]);
    assert.deepEqual((await runs(flow)).map(({ state, tries }) => [state, tries]), [["done", 2], ["done", 1]]);
  });

  alone("what stops Hyphen again and again is given up", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([to(connection, "/deadly")], { from });
    answers["/deadly"] = { status: 500 };
    await say(device);
    await quiet(flow);
    delete answers["/deadly"];
    await sql("update flow_delivery set state = 'working', tries = 5, due_at = now() where flow = $1", [flow.id]);
    await sql("update flow_run set state = 'working', tries = 5, due_at = now(), finished_at = null where flow = $1", [flow.id]);
    await lookEverywhere();
    await quiet(flow);
    const [[run], [delivery]] = [await runs(flow), await deliveries(flow)];
    assert.deepEqual([run.state, run.problems[0].text, delivery.state, delivery.problem, at("/deadly").length], ["failed", "Hyphen stopped each time it was at this", "failed", "Hyphen stopped each time it was at this", 1]);
  });

  alone("only changes go on, also over a restart of the work", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    const flow = await publish([step("changed", { values: ["{{ message.payload.t }}"] }), to(connection, "/changed", { body: "{{ message.payload.t }}" })], { from });
    for (const t of [1, 1, 2, 2, 2, 1]) await say(device, { payload: { t } });
    await quiet(flow);
    assert.deepEqual(at("/changed").map(({ body }) => body), [1, 2, 1]);
  });

  alone("old ones go, and what somebody may still want stays longer", async () => {
    const connection = await web();
    const from = await one();
    const device = await deviceOf(from);
    answers["/old"] = () => (at("/old").length > 1 ? { status: 400 } : {});
    const flow = await publish([to(connection, "/old")], { from });
    for (const n of [1, 2, 3]) await say(device, { n });
    await quiet(flow);
    const age = (days) => sql(`update flow_delivery set created_at = now() - make_interval(days => $2) where flow = $1`, [flow.id, days]);
    const left = async () => (await forgetOld(), (await deliveries(flow)).map(({ state }) => state));
    assert.deepEqual(await left(), ["delivered", "failed", "failed"]);
    await age(8);
    assert.deepEqual(await left(), ["failed", "failed"]);
    await age(31);
    assert.deepEqual(await left(), []);
    assert.equal((await runs(flow)).length, 3);
    await sql(`update flow_run set created_at = now() - interval '8 days' where flow = $1`, [flow.id]);
    await forgetOld();
    assert.equal((await runs(flow)).length, 0);
  });
});

test("two copies of Hyphen share the work: each message once, and in order", { timeout: 40_000 }, async () => {
  // As on an install with several copies of the API behind one address.
  const { spawn } = await import("node:child_process");
  const folder = mkdtempSync(join(tmpdir(), "hyphen-connections-"));
  const extra = { format: 1, name: "extra", title: "Extra", actions: [{ name: "a", title: "A", request: { method: "POST", url: "https://extra.example/" } }] };
  writeFileSync(join(folder, "extra.json"), JSON.stringify(extra));
  writeFileSync(join(folder, "broken.json"), JSON.stringify({ ...extra, name: "broken", actions: [] }));
  const ports = await Promise.all([1, 2].map(() => new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); })));
  const second = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "test/support/serve.ts"], { env: { ...stack.env, HYPHEN_CONNECTIONS: folder, SERVICE_PORT: String(ports[0]), TEST_CONTROL_PORT: String(ports[1]) }, stdio: "ignore", detached: true });
  const control = `http://127.0.0.1:${ports[1]}`;
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${control}/calls`).then(({ ok }) => ok, () => false)) break;
      if (i > 150) throw new Error("the second copy did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    const services = await fetch(`http://127.0.0.1:${ports[0]}/api/v2/connections/services`, { headers: { authentication: `Bearer ${session(MANAGER)}` } });
    assert.deepEqual((await services.json()).map(({ name }) => name), ["extra", "mqtt", "notebook", "parabl", "web"], "with the one from the folder, without the broken one");
    const connection = await web();
    const site = await make("sites", { name: "S", timezone: "UTC" });
    const devices = await Promise.all([1, 2, 3, 4, 5].map(() => createDevice({ site: site.id })));
    const flow = await publish([
      step("remember", { value: "{{ message.n }}", as: "last" }),
      step("changed", { values: ["{{ message.n }}"] }),
      to(connection, "/shared", { body: { d: "{{ message.device }}", n: "{{ message.n }}", last: "{{ found.last.value }}" } }),
    ], { from: { kind: "site", id: site.id } });
    // Both copies take messages in, and each gets half of the nudges.
    for (let n = 1; n <= 20; n++) {
      await Promise.all(devices.map(({ identity }, i) => {
        const body = JSON.stringify({ topic: `Hy/Post/Reading/${identity}`, message: JSON.stringify({ device: identity, n }) });
        return fetch(`${(n + i) % 2 ? control : stack.control}/device-message`, { method: "POST", body }).then((res) => assert.ok(res.ok));
      }));
    }
    await quiet(flow);
    for (const { identity } of devices) {
      const mine = at("/shared").map(({ body }) => body).filter(({ d }) => d === identity);
      assert.deepEqual(mine.map(({ n, last }) => [last ?? 0, n]), Array.from({ length: 20 }, (_, i) => [i, i + 1]));
    }
    await call("DELETE", `flows/${flow.id}`, { as: USER_MANAGER });
  } finally {
    process.kill(-second.pid, "SIGKILL");
    rmSync(folder, { recursive: true });
  }
});
