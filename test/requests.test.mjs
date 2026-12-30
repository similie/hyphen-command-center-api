// What every generated route refuses, whichever resource it is.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, make, routes, sql, takeCalls } from "./support/api.mjs";

const { MANAGER, ADMIN } = ROLE;
const id = randomUUID();
/** They look like a choice, and choose everything. */
const EVERYTHING = [{}, [], null, { id: null }, { name: {} }, { or: [] }, { or: [{}] }, [{}], [{ id }, {}], { or: [{ id }, {}] }, { name: { contains: "" } }, { name: { made_up: null } }, { id, or: [{}] }];

test("a change or a removal that doesn't say of what is refused, everywhere", async () => {
  const device = await createDevice();
  const resources = [...new Set((await routes()).filter((r) => r.method === "DELETE").map((r) => r.path.replace(/^\//, "")).filter((path) => !path.includes("/")))];
  let refused = 0;
  for (const name of resources) {
    for (const query of EVERYTHING) {
      for (const [method, body] of [
        ["PUT", { query, update: { name: "all of them" } }],
        ["DELETE", query],
      ]) {
        const res = await call(method, name, { as: ADMIN, body });
        // 403 is a route that nobody may use.
        assert.ok([400, 403].includes(res.status), `${method} ${name} ${JSON.stringify(body)} -> ${res.status} ${res.text.slice(0, 80)}`);
        if (res.status === 400) refused++;
      }
    }
    assert.ok([400, 403].includes((await call("PUT", name, { as: ADMIN, body: { update: { name: "x" } } })).status), name);
  }
  assert.ok(refused > 100, `only ${refused}`);
  assert.equal((await call("GET", `devices/${device.id}`, { as: ADMIN })).json.name, device.name);
});

test("one that does say it still works", async () => {
  const [one, other] = [await createDevice(), await createDevice()];
  const query = { id: one.id };
  assert.equal((await call("PUT", "devices", { as: MANAGER, body: { query, update: { name: "New name" } } })).status, 200);
  assert.deepEqual((await sql("select name from device where id = any($1) order by name", [[one.id, other.id]])).map((r) => r.name), ["New name", other.name]);
  assert.equal((await call("DELETE", "devices", { as: MANAGER, body: query })).status, 200);
  assert.deepEqual((await sql("select id from device where id = any($1)", [[one.id, other.id]])).map((r) => r.id), [other.id]);
});

test("a certificate is renewed for one device, chosen by its id", async () => {
  const [device] = [await createDevice(), await createDevice()];
  await takeCalls();
  for (const body of [{}, [], { id: null }, { id: "x" }, { id: [device.id] }, { name: device.name }, { id: randomUUID() }]) {
    const res = await call("POST", "devices/invalidate-certificate", { as: MANAGER, body });
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status}`);
  }
  assert.deepEqual(await takeCalls(), []);
  const res = await call("POST", "devices/invalidate-certificate", { as: MANAGER, body: { id: device.id } });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.map((d) => d.id), [device.id]);
  assert.deepEqual(await takeCalls(), [
    { what: "certificate removed", detail: device.identity },
    { what: "certificate made", detail: device.identity },
  ]);
});

test("a new record can't take the place of one that exists", async () => {
  const device = await createDevice();
  const values = {
    devices: { name: "d" },
    repositories: { name: "r", url: "u", branch: "main", containerName: "c", buildPath: "b", sshKey: "k", meta: {} },
    decoders: { name: `d ${randomUUID()}`, codec: "return {}" },
    forwardmaps: { name: "m", values: { a: "b" } },
    forwardtemplates: { name: "t", enabled: true, targets: [] },
    forwarders: { name: "f", topicPattern: "Hy/#", targets: [], owner: device.id, ownedBy: "device" },
    parameters: { name: "p", key: "k", value: "v", owner: device.id, ownedBy: "integration" },
  };
  for (const [path, body] of Object.entries(values)) {
    const first = await make(path, body);
    const taken = { ...body, id: first.id, name: `other ${randomUUID()}` };
    const tries = [["", taken], ["", [taken]], ["/seek", { criteria: { name: randomUUID() }, initialValues: taken }]];
    for (const [more, sent] of tries) {
      const res = await call("POST", path + more, { as: ADMIN, body: sent });
      if (path === "parameters" && more) continue; // nobody may use that one
      assert.equal(res.status, 400, `${path}${more} ${Array.isArray(sent)} -> ${res.status} ${res.text.slice(0, 100)}`);
    }
    const [still] = (await call("GET", path, { as: ADMIN, query: { where: { id: first.id } } })).json;
    assert.equal(still.name, first.name, path);
    assert.equal((await call("POST", path, { as: ADMIN, body: { ...body, name: `n ${randomUUID()}`, id: "1" } })).status, 400, path);
  }
  // The form of a forwarder chooses the id of a new one.
  const chosen = randomUUID();
  assert.equal((await make("forwarders", { ...values.forwarders, id: chosen })).id, chosen);
});

test("a batch size that isn't a number is refused, and the API goes on", async () => {
  await createDevice();
  for (const size of ["abc", "0", "-1", "1.5", "1e9", "NaN", "10001", "%20"]) {
    const res = await call("GET", `devices/stream-batch/${size}`, { as: ADMIN });
    assert.equal(res.status, 400, `${size} -> ${res.status}`);
  }
  assert.equal((await call("GET", "devices/stream-batch/500", { as: ADMIN })).status, 200);
  for (const query of [{ where: { nothing_like_it: 1 } }, { where: "{" }, { sort: { nothing_like_it: "ASC" } }]) {
    const res = await call("GET", "devices/stream-batch/10", { as: ADMIN, query });
    assert.equal(res.status, 400, `${JSON.stringify(query)} -> ${res.status}`);
  }
  assert.ok((await call("GET", "devices/stream-batch/10", { as: ADMIN, query: { where: { name: "Test device" }, sort: { name: "ASC" } } })).text.includes("Test device"));
  assert.equal((await call("GET", "devices/count", { as: ADMIN })).status, 200);
});
