// What the tests of flows share: another system, drawings, and time that goes by.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { ROLE, call, createDevice, deviceMessage, lookEverywhere, make, sql, until } from "./api.mjs";

const { USER_MANAGER, ADMIN } = ROLE;

// ---------- somebody else's system
export const got = [];
/** What it answers by path. Without one, everything is fine. */
export const answers = {};
export let address;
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
export const at = (path) => got.filter(({ url }) => url.split("?")[0] === path);

// ---------- making things
export const step = (kind, settings = {}, id = kind) => ({ id, kind, settings });
export const web = async (more = {}, inside = [new URL(address).host]) => {
  const connection = await make("connections", { name: `web ${randomUUID()}`, service: "web", values: { address }, ...more }, USER_MANAGER);
  if (inside) await call("PUT", `connections/${connection.id}/inside`, { as: ADMIN, body: { addresses: inside } });
  return connection;
};
export const to = (connection, path, values = {}, id = "send") => step("send", { connection: connection.id, action: "request", values: { path, ...values } }, id);
const inRow = (steps) => steps.map(({ id }, i) => ({ from: i ? steps[i - 1].id : "start", to: id }));
export const draw = (steps, { from = { kind: "everything" }, topics = [], wires } = {}) => ({ format: 1, start: { from, topics }, steps, wires: wires ?? inRow(steps) });
const made = [];
export const publish = async (steps, start) => {
  const flow = await make("flows", { name: `f ${randomUUID()}`, draft: draw(steps, start) }, USER_MANAGER);
  made.push(flow.id);
  const answer = await call("POST", `flows/${flow.id}/publish`, { as: USER_MANAGER, body: {} });
  assert.ok(answer.status < 300, answer.text);
  return answer.json;
};
/** Each test has its own flows, and no other listens in. */
export const alone = (name, run) =>
  test(name, async () => {
    try {
      await run();
    } finally {
      for (const id of made.splice(0)) await call("DELETE", `flows/${id}`, { as: USER_MANAGER });
    }
  });
export const one = async (values) => ({ kind: "device", id: (await createDevice(values)).id });
export const say = (device, content = { payload: { t: 1 } }, topic = `Hy/Post/Reading/${device.identity}`) =>
  deviceMessage(topic, typeof content === "string" ? content : JSON.stringify({ device: device.identity, ...content }));
export const deviceOf = async ({ id }) => (await sql("select id, identity, name from device where id = $1", [id]))[0];
export const runs = (flow) => sql("select * from flow_run where flow = $1 order by place", [flow.id]);
export const deliveries = (flow) => sql("select * from flow_delivery where flow = $1 order by place", [flow.id]);
export const quiet = (flow) =>
  until("the flow is quiet", async () => {
    const [{ n }] = await sql("select (select count(*) from flow_run where flow = $1 and finished_at is null and due_at <= now()) + (select count(*) from flow_run where flow = $1 and state = 'working' and finished_at is null) + (select count(*) from flow_delivery where flow = $1 and finished_at is null and (due_at <= now() or state = 'working')) as n", [flow.id]);
    return Number(n) === 0;
  });
/** Time goes by. */
export const later = async (flow, seconds) => {
  for (const table of ["flow_run", "flow_delivery"]) await sql(`update ${table} set due_at = due_at - make_interval(secs => $2) where flow = $1 and finished_at is null and state = 'waiting'`, [flow.id, seconds]);
  await lookEverywhere();
  await quiet(flow);
};
