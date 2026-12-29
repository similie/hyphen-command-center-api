// Drawings to start from. The one for Parabl has to give exactly what Parabl gets today.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, make, stack, until } from "./support/api.mjs";
import { alone, deviceOf, one, say } from "./support/flows.mjs";

const { USER_MANAGER, MANAGER, VISITOR } = ROLE;
const templates = async () => (await call("GET", "flows/templates", { as: MANAGER })).json;
const parabl = async () => (await templates()).find(({ name }) => name === "parabl");
/** What goes to Parabl for a message, as it is written. */
const sent = async (message) => {
  const { document } = await parabl();
  const res = await fetch(`${stack.control}/run-flow`, { method: "POST", body: JSON.stringify({ document, message }) });
  const { sends, problems } = await res.json();
  assert.equal(sends.length, 1);
  return { body: JSON.stringify(sends[0].content.message), problems };
};

describe("a template", () => {
  test("is there to start from, for whoever may see flows", async () => {
    const { document, ...about } = await parabl();
    assert.deepEqual(Object.keys(about).sort(), ["about", "format", "name", "notes", "title"]);
    assert.deepEqual(document.start, { from: { kind: "everything" }, topics: ["Hy/Post/Black"] });
    assert.deepEqual(document.steps.map(({ kind, settings }) => [kind, settings.connection]), [["fields", undefined], ["send", "parabl"]]);
    assert.equal((await call("GET", "flows/templates", { as: VISITOR })).status, 403);
  });

  alone("becomes a flow with a connection of its service", async () => {
    const { document, notes } = await parabl();
    const connection = await make("connections", { name: `p ${randomUUID()}`, service: "parabl", secrets: { authentication: "one-key", secret: "other-key" } }, USER_MANAGER);
    const draft = { ...document, steps: document.steps.map((step) => (step.kind === "send" ? { ...step, settings: { ...step.settings, connection: connection.id } } : step)) };
    const { problems, warnings } = (await call("POST", "flows/check", { as: USER_MANAGER, body: { document: draft } })).json;
    assert.deepEqual(problems, []);
    assert.deepEqual([...new Set(warnings.map(({ code }) => code))], ["shared_name"]);
    const flow = await make("flows", { name: `f ${randomUUID()}`, notes, draft }, USER_MANAGER);
    // Nobody publishes it here: it would go to the real one.
    const from = await one();
    const device = await deviceOf(from);
    await say(device, { payload: { t: 21.5 } }, "Hy/Post/Black");
    const messages = await until("the message to be stored", async () => {
      const { json } = await call("POST", "flows/messages", { as: USER_MANAGER, body: { start: { ...document.start, from } } });
      return json.length && json;
    });
    assert.deepEqual(messages.map(({ topic }) => topic), ["Hy/Post/Black"]);
    const trial = (await call("POST", "flows/try", { as: USER_MANAGER, body: { document: draft, message: { stored: messages[0].id } } })).json;
    assert.equal(trial.taken, true);
    assert.deepEqual(trial.steps.parabl.visits[0].sends, {
      kind: "request",
      method: "POST",
      url: "https://my.parabl.io/api/v1/devices/simplify",
      headers: { "user-agent": "Hyphen", "content-type": "application/json", authentication: "•••", secret: "•••" },
      body: JSON.stringify({ device: device.identity, payload: { temperature: 21.5 } }),
    });
    await call("DELETE", `flows/${flow.id}`, { as: USER_MANAGER });
  });
});

describe("the one for Parabl", () => {
  test("knows every short name", async () => {
    const short = "sol pre s s_d ws wd gws t a_p p h hst x y wsn wse vwc bat b_v wl b_c_flow b_t_flow b_c_flow_0 b_t_flow_0 b_c_flow_1 b_t_flow_1 s_v s_t".split(" ");
    const long = "solar precipitation strikes strike_distance wind_speed wind_direction gust_wind_speed temperature atmospheric_pressure pressure humidity humidity_sensor_temperature x_orientation y_orientation wind_speed_north wind_speed_east vwc bat_percent battery_voltage hydrometric_level c_flow t_flow c_flow_0 t_flow_0 c_flow_1 t_flow_1 photovoltaic_voltage soil_temp".split(" ");
    const row = (names) => Object.fromEntries(names.map((name, i) => [name, i]));
    const { body, problems } = await sent({ device: "a", payload: row(short) });
    assert.equal(body, JSON.stringify({ device: "a", payload: row(long) }));
    assert.deepEqual(problems, []);
    for (const level of ["wl", "wl_pw", "dist", "dist_0", "dist_1"]) assert.equal((await sent({ payload: { [level]: 7 } })).body, '{"payload":{"hydrometric_level":7}}');
  });

  test("keeps all the rest, in its order", async () => {
    const message = { device: "a", target: 1, date: "2026-12-29T05:11:00Z", __id: "a-1", payload: { b_p: -1.5, t: null, temperature_raw: "x", h: 0 }, "payload-1": { t: 3, list: [1, { t: 2 }] }, t: 9 };
    assert.equal((await sent(message)).body, '{"device":"a","target":1,"date":"2026-12-29T05:11:00Z","__id":"a-1","payload":{"b_p":-1.5,"temperature":null,"temperature_raw":"x","humidity":0},"payload-1":{"temperature":3,"list":[1,{"t":2}]},"t":9}');
    assert.equal((await sent({ payload: '{"t":3}' })).body, '{"payload":{"temperature":3}}', "readings that are written as text");
  });

  test("gives several soil sensors a name each, and says when two readings get the same one", async () => {
    assert.deepEqual(await sent({ payload: { vwc_1: 1, vwc_2: 2, s_t_1: 3, s_t_2: 4 } }), { body: '{"payload":{"vwc":1,"vwc_1":2,"soil_temp":3,"soil_temp_1":4}}', problems: [] });
    const { body, problems } = await sent({ payload: { dist_0: 5, t: 1, dist_1: 6 } });
    assert.equal(body, '{"payload":{"hydrometric_level":6,"temperature":1}}', "the last one wins, in the place of the first");
    assert.deepEqual(problems.map(({ code, warning }) => [code, warning]), [["same_name", true]]);
  });
});
