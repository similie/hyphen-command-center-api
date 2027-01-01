import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, routes, sign, sql } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const NOBODY = "nobody"; // no signed-in person, whatever their role
const id = ":id(\\d+|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})";
const value = id.replace(":id", ":value");

/** The routes every resource gets. `read` and `change` are the lowest role. */
const generated = (name, read, change, own = {}) => {
  const table = {
    "GET ": read,
    [`GET /${id}`]: read,
    "GET /schema": read,
    "GET /count": read,
    "GET /sum/:attr": read,
    "GET /avg/:attr": read,
    "GET /stream-batch/:limiter": ADMIN,
    "GET /stream": ADMIN,
    "POST ": change,
    "POST /seek": change,
    "PUT ": change,
    [`PUT /${id}`]: change,
    "DELETE ": change,
    [`DELETE /${id}`]: change,
    "DELETE /seek": change,
    [`PUT /${id}/:attr/${value}`]: change,
    [`DELETE /${id}/:attr/${value}`]: change,
    ...own,
  };
  return Object.fromEntries(Object.entries(table).map(([k, v]) => [k.replace(" ", ` ${name}`), v]));
};
const none = (...keys) => Object.fromEntries(keys.map((k) => [k, NOBODY]));
const RAW = ["GET /stream", "GET /stream-batch/:limiter"]; // these skip the step that hides secrets
const READS = ["GET ", `GET /${id}`, "GET /schema", "GET /count", "GET /sum/:attr", "GET /avg/:attr", ...RAW];

// Adding to a list one id at a time would skip the checks on what is saved.
const NO_LISTS = none(`PUT /${id}/:attr/${value}`, `DELETE /${id}/:attr/${value}`, ...RAW);

const TABLE = {
  ...generated("devices", VISITOR, MANAGER, {
    "GET /statistics": VISITOR,
    "GET /details/:identity": VISITOR,
    "GET /sensor/:id": VISITOR,
    "GET /latest": VISITOR,
    "GET /readings": VISITOR,
    "GET /history": VISITOR,
    "GET /heard": VISITOR,
    "GET /measured": VISITOR,
    "PUT /sensor-setting": MANAGER,
    "POST /invalidate-certificate": MANAGER,
    "POST /timezone": MANAGER,
    "POST /sensor": MANAGER,
    "PUT /sensor": MANAGER,
    "DELETE /sensor": MANAGER,
    "POST /ota": MANAGER,
    "GET /ota/:deviceId/:buildId": NOBODY, // only the device, with its own key
    "GET /artifacts/:deviceId/:buildId": MANAGER,
    "POST /local-flash": MANAGER,
    "POST /settings": MANAGER,
    "GET /settings/:deviceId": MANAGER,
  }),
  ...generated("firmware", NOBODY, NOBODY, {
    "GET /versions": MANAGER,
    "POST /look": USER_MANAGER,
    "POST /file": USER_MANAGER,
    "DELETE /versions/:id": USER_MANAGER,
    "POST /versions/:id/board/:device": MANAGER,
    ...none(...RAW),
  }),
  ...generated("heartbeats", NOBODY, NOBODY, { "GET ": VISITOR, "GET /schema": VISITOR, ...none(...RAW) }),
  ...generated("registrations", NOBODY, NOBODY, { "GET ": VISITOR, "GET /schema": VISITOR, ...none(...RAW) }),
  ...generated("streams", NOBODY, NOBODY, { "GET ": VISITOR, "GET /schema": VISITOR, "GET /count": VISITOR, ...none(...RAW) }),
  ...generated("devicesconfig", NOBODY, NOBODY, {
    "GET ": MANAGER,
    "GET /schema": MANAGER,
    "POST ": MANAGER,
    "PUT ": MANAGER,
    "POST /publish": MANAGER,
    ...none(...RAW),
  }),
  ...generated("commanddescriptions", MANAGER, USER_MANAGER, NO_LISTS),
  ...generated("sensors", VISITOR, USER_MANAGER, { "GET /usage": VISITOR }),
  ...generated("highlights", VISITOR, USER_MANAGER, NO_LISTS),
  ...generated("sites", VISITOR, MANAGER, NO_LISTS),
  ...generated("deviceprofiles", VISITOR, USER_MANAGER, none(...RAW)),
  ...generated("forwarders", MANAGER, USER_MANAGER),
  ...generated("flows", MANAGER, USER_MANAGER, {
    ...Object.fromEntries(["GET /live", "GET /:id/live", "GET /:id/answers", "GET /:id/log", "GET /lost", "GET /templates"].map((route) => [route, MANAGER])),
    ...Object.fromEntries(["check", ":id/publish", "messages", "try", "again", "drop", ":id/past", ":id/past/count", ":id/past/stop"].map((route) => [`POST /${route}`, USER_MANAGER])),
    ...NO_LISTS,
  }),
  ...generated("flowversions", MANAGER, NOBODY, none(...RAW)),
  ...generated("flowruns", MANAGER, NOBODY, none(...RAW)),
  ...generated("flowdeliveries", MANAGER, NOBODY, none(...RAW)),
  ...generated("connections", MANAGER, USER_MANAGER, { "GET /services": MANAGER, "PUT /:id/inside": ADMIN, ...NO_LISTS }),
  ...generated("forwardtemplates", MANAGER, USER_MANAGER),
  ...generated("forwardmaps", MANAGER, USER_MANAGER),
  ...generated("parameters", NOBODY, NOBODY, {
    "GET ": MANAGER,
    "GET /schema": MANAGER,
    "POST ": USER_MANAGER,
    "PUT ": ADMIN,
    "DELETE ": USER_MANAGER,
    [`DELETE /${id}`]: USER_MANAGER,
    "DELETE /seek": USER_MANAGER,
    ...none(...RAW),
  }),
  ...generated("problems", NOBODY, NOBODY, {
    "GET /recent": VISITOR,
    "POST /:id/take": MANAGER,
    "POST /:id/release": MANAGER,
    "POST /:id/close": MANAGER,
    ...none(...RAW),
  }),
  ...generated("visits", NOBODY, NOBODY, {
    "GET /keys": MANAGER,
    "GET /recent": MANAGER,
    "POST /record": MANAGER,
    ...none(...RAW),
  }),
  ...generated("buildsettings", NOBODY, NOBODY, {
    "GET /device/:device": MANAGER,
    "PUT /device/:device": MANAGER,
    "GET /profile/:profile": MANAGER,
    ...none(...RAW),
  }),
  ...generated("publicpages", NOBODY, NOBODY, {
    "GET /device/:device": MANAGER,
    "PUT /device/:device": ADMIN,
    "POST /device/:device/link": ADMIN,
    "GET /shown": NOBODY,
    "GET /history": NOBODY,
    ...none(...RAW),
  }),
  ...generated("decoders", USER_MANAGER, ADMIN, { "POST /test": ADMIN, "GET /check": USER_MANAGER }),
  ...generated("repositories", USER_MANAGER, ADMIN, none(...RAW)),
  ...generated("certificates", NOBODY, NOBODY, { "GET /download/:identity": ADMIN, ...none(...RAW) }),
  "POST mcp": NOBODY, // only an agent, see agents.test.mjs
  "GET agents/rules": MANAGER,
  "PUT agents/rules": ADMIN,
  "POST agents/stop": MANAGER,
  "GET agents/:id/calls": MANAGER,
  "DELETE agents/:id/orders": MANAGER,
  // Only an app, see apps.test.mjs.
  "GET apps/v1": NOBODY,
  "GET apps/v1/sites": NOBODY,
  "GET apps/v1/profiles": NOBODY,
  "GET apps/v1/highlights": NOBODY,
  "GET apps/v1/devices": NOBODY,
  "GET apps/v1/devices/:device": NOBODY,
  "GET apps/v1/devices/:device/readings": NOBODY,
  "GET apps/v1/latest": NOBODY,
  "GET apps/v1/problems": NOBODY,
  "GET apps/v1/listeners": NOBODY,
  "POST apps/v1/listeners/:name": NOBODY,
  "DELETE apps/v1/listeners/:name": NOBODY,
  "POST apps/v1/devices/:device/orders": NOBODY,
  "GET apps/v1/orders/:id": NOBODY,
  "DELETE apps/v1/orders/:id": NOBODY,
  "DELETE apps/:id/orders": ADMIN,
};

// A request that gets past the role check and then does nothing much.
const example = (route) => {
  const [method, path] = route.split(" ");
  const missing = randomUUID();
  const filled = path
    .replace(id, missing)
    .replace(value, randomUUID())
    .replace(":attr", "id")
    .replace(":limiter", "10")
    .replace(/:\w+/g, () => randomUUID());
  const bodies = {
    PUT: { query: { id: missing }, update: { name: "x" }, deviceId: missing },
    DELETE: { id: missing, deviceId: missing, sensorKey: "x" },
    POST: { id: missing, deviceId: missing, device: missing, tz: 0, criteria: { id: missing }, initialValues: { name: "x" } },
  };
  const options = { body: bodies[method] };
  if (method === "GET") options.query = { limit: "1" };
  return [method, filled, options];
};
const refused = (status) => status === 401 || status === 403;

// One of the routes below stops every agent of this install.
after(() => call("PUT", "agents/rules", { as: ADMIN, body: { stopped: false } }));

test("every route has a line in the table, and every line has a route", async () => {
  const real = [...new Set((await routes()).map((r) => `${r.method} ${r.path}`))].sort();
  assert.deepEqual(real, Object.keys(TABLE).sort());
});

for (const [name, role] of Object.entries(ROLE)) {
  test(`${name} reaches exactly the routes in the table`, async () => {
    const wrong = [];
    for (const [route, lowest] of Object.entries(TABLE)) {
      const [method, path, options] = example(route);
      const { status } = await call(method, path, { ...options, as: role });
      const allowed = lowest !== NOBODY && role >= lowest;
      if (refused(status) === allowed) wrong.push(`${route} -> ${status}, expected ${allowed ? "access" : "refusal"}`);
    }
    assert.deepEqual(wrong, []);
  });
}

test("no route answers without a session, or with a session that has no role", async () => {
  const uid = randomUUID();
  for (const as of [undefined, "nonsense", sign({ uid }), sign({ uid, name: "x" }), sign({ uid, user: { uid } }), sign({ uid, user: { uid, role: "5" } })]) {
    const open = [];
    for (const route of Object.keys(TABLE)) {
      const [method, path, options] = example(route);
      const { status } = await call(method, path, { ...options, as });
      if (!refused(status)) open.push(`${route} -> ${status}`);
    }
    assert.deepEqual(open, []);
  }
});

test("the session for a public page opens that page and nothing else", async () => {
  const page = "2".repeat(16);
  const open = [];
  for (const route of Object.keys(TABLE)) {
    const [method, path, options] = example(route);
    const { status } = await call(method, path, { ...options, as: sign({ page }) });
    if (!refused(status)) open.push(route);
  }
  assert.deepEqual(open.sort(), ["GET publicpages/history", "GET publicpages/shown"]);
  // With a person, an agent or an app in it, it isn't one.
  const uid = randomUUID();
  const mixed = [{ page, uid, user: { uid, role: 5 } }, { page, app: { id: uid, name: "x", may: "read", sites: null } }, { page, agent: {} }, { page: "x" }, { page: { length: 16 } }];
  for (const as of mixed) assert.equal((await call("GET", "publicpages/shown", { as: sign(as) })).status, 403, JSON.stringify(as));
});

test("a new route that nobody wrote a rule for is refused, even for an admin", async () => {
  for (const path of ["devices/unlisted", "unlisted"]) {
    const res = await call("GET", path, { as: ADMIN });
    assert.equal(res.status, 403, `${path}: ${res.text}`);
  }
});

test("the map on the home page gets every device, in batches, for everyone who may see devices", async () => {
  const made = [await createDevice(), await createDevice(), await createDevice()].map((d) => d.id);
  for (const as of [VISITOR, MANAGER, USER_MANAGER, ADMIN]) {
    const res = await call("GET", "devices/stream-batch/2", { as });
    assert.equal(res.status, 200, `role ${as}`);
    const batches = res.text.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(batches.every((batch) => batch.length <= 2));
    const ids = batches.flat().map((d) => d.id);
    assert.ok(made.every((id) => ids.includes(id)));
  }
  assert.equal((await call("GET", "devices/stream-batch/2", { as: ROLE.GUEST })).status, 403);
  // Only the request the map makes. The rest of what this route can do is for admins.
  for (const query of [{ sort: "name ASC" }, { where: { name: "x" } }, { populate: "*" }, { limit: "1" }])
    assert.equal((await call("GET", "devices/stream-batch/2", { as: VISITOR, query })).status, 403, JSON.stringify(query));
  for (const size of ["0", "-1", "abc", "1.5", "100000", "%31%00"])
    assert.ok([403, 400, 404].includes((await call("GET", `devices/stream-batch/${size}`, { as: VISITOR })).status), size);
  assert.equal((await call("GET", "devices/stream", { as: VISITOR })).status, 403);
});

test("another way of writing an address doesn't get around its rule", async () => {
  for (const path of ["DEVICES", "devices/", "devices//", "certificates/download/%61", "Certificates/Download/a/", "devices/%2e%2e/devices"]) {
    const { status } = await call("GET", path, { as: ROLE.GUEST });
    assert.ok(refused(status) || status === 404, `${path} -> ${status}`);
  }
  assert.equal((await call("HEAD", "devices", { as: ROLE.GUEST })).status, 403);
});

const forwarder = (owner, ownedBy, extra = {}) => ({ id: randomUUID(), name: "f", topicPattern: "Hy/#", targets: [], owner, ownedBy, ...extra });

test("a manager looks after the forwarders of a device, and no others", async () => {
  const device = await createDevice();
  const mine = forwarder(device.id, "device");
  const system = forwarder(randomUUID(), "system");
  assert.equal((await call("POST", "forwarders", { as: MANAGER, body: mine })).status, 200);
  assert.equal((await call("POST", "forwarders", { as: USER_MANAGER, body: system })).status, 200);

  const as = MANAGER;
  assert.equal((await call("PUT", `forwarders/${mine.id}`, { as, body: { ...mine, name: "renamed" } })).json?.name, "renamed");
  for (const [method, path, body] of [
    ["POST", "forwarders", forwarder(randomUUID(), "system")],
    ["POST", "forwarders", forwarder(undefined, undefined)],
    ["POST", "forwarders", forwarder(randomUUID(), "device")], // no such device
    ["POST", "forwarders", [forwarder(device.id, "device"), forwarder(randomUUID(), "system")]],
    ["PUT", `forwarders/${mine.id}`, { ownedBy: "system" }],
    ["PUT", `forwarders/${mine.id}`, { owner: system.owner }],
    ["PUT", `forwarders/${system.id}`, { name: "x" }],
    ["PUT", `forwarders/${system.id}`, { owner: device.id, ownedBy: "device" }],
    ["DELETE", `forwarders/${system.id}`],
    ["PUT", "forwarders", { query: { id: mine.id }, update: { name: "x" } }],
    ["DELETE", "forwarders", { id: system.id }],
  ]) {
    const res = await call(method, path, { as, body });
    assert.equal(res.status, 403, `${method} ${path} ${JSON.stringify(body)}: ${res.text}`);
  }
  // It would take the place of the system's own.
  assert.equal((await call("POST", "forwarders", { as, body: { ...system, owner: device.id, ownedBy: "device" } })).status, 400);
  const [row] = await sql(`select name, "owned_by" from forwarder where id = $1`, [system.id]);
  assert.deepEqual(row, { name: "f", owned_by: "system" });
  assert.equal((await call("DELETE", `forwarders/${mine.id}`, { as })).status, 200);
});

test("a manager saves and removes the values of a device's forwarder, and no others", async () => {
  const device = await createDevice();
  const mine = forwarder(device.id, "device");
  const system = forwarder(randomUUID(), "system");
  for (const body of [mine, system]) await call("POST", "forwarders", { as: ADMIN, body });
  const parameter = (owner, ownedBy = "integration") => ({ name: "p", key: "k", value: "v", secret: true, owner, ownedBy });

  const saved = await call("POST", "parameters", { as: MANAGER, body: parameter(mine.id) });
  assert.equal(saved.status, 200, saved.text);
  const theirs = await call("POST", "parameters", { as: USER_MANAGER, body: parameter(system.id) });
  assert.equal(theirs.status, 200, theirs.text);

  // The form saves the values first and the new forwarder after them.
  assert.equal((await call("POST", "parameters", { as: MANAGER, body: parameter(randomUUID()) })).status, 200);
  for (const body of [parameter(system.id), parameter(mine.id, "system"), parameter(undefined)])
    assert.equal((await call("POST", "parameters", { as: MANAGER, body })).status, 403, JSON.stringify(body));
  assert.equal((await call("POST", "parameters", { as: MANAGER, body: { ...parameter(mine.id), id: theirs.json.id } })).status, 400);
  assert.equal((await call("DELETE", `parameters/${theirs.json.id}`, { as: MANAGER })).status, 403);
  assert.equal((await call("DELETE", `parameters/${saved.json.id}`, { as: MANAGER })).status, 200);
});
