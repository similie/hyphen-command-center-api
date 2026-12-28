import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, deviceMessage, sql } from "./support/api.mjs";

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = ROLE;
const SSH = "secret-ssh-key-value";
const WIFI = "secret-wifi-value";

const repository = async () =>
  (
    await call("POST", "repositories", {
      as: ADMIN,
      body: { name: "r", url: "git@example.test:r.git", branch: "main", containerName: "c", buildPath: "b", sshKey: SSH, meta: {} },
    })
  ).json;
const profile = async (extra = {}) =>
  (
    await call("POST", "deviceprofiles", {
      as: ADMIN,
      body: {
        name: "p",
        script: `pass=${WIFI}`,
        configSchema: { wifi_pass: "string" },
        defConfigSchema: { wifi_pass: WIFI, sim_pin: "4321" },
        ...extra,
      },
    })
  ).json;

test("a repository's SSH key never comes back, not even to an admin", async () => {
  const made = await repository();
  assert.ok(made.id);
  assert.ok(!JSON.stringify(made).includes(SSH), "when creating it");
  for (const as of [USER_MANAGER, ADMIN]) {
    for (const path of ["repositories", `repositories/${made.id}`, "repositories/stream", "repositories/stream-batch/5"]) {
      const res = await call("GET", path, { as });
      assert.ok(!res.text.includes(SSH), `${path} as ${as}`);
    }
  }
  const saved = await call("PUT", `repositories/${made.id}`, { as: ADMIN, body: { ...made, branch: "next" } });
  assert.equal(saved.json.branch, "next");
  assert.ok(!saved.text.includes(SSH));
  assert.equal((await sql("select ssh_key from repository where id = $1", [made.id]))[0].ssh_key, SSH, "it is kept");
});

test("a new SSH key can be saved, and an empty box keeps the current one", async () => {
  const made = await repository();
  const key = async () => (await sql("select ssh_key from repository where id = $1", [made.id]))[0].ssh_key;
  await call("PUT", `repositories/${made.id}`, { as: ADMIN, body: { ...made, name: "r2", sshKey: "" } });
  assert.equal(await key(), SSH);
  await call("PUT", `repositories/${made.id}`, { as: ADMIN, body: { ...made, sshKey: "another key" } });
  assert.equal(await key(), "another key");
});

test("nobody can find out an SSH key by searching or sorting", async () => {
  await repository();
  for (const query of [
    { where: { sshKey: { contains: "secret-" } } },
    { where: { or: [{ sshKey: { contains: "secret-" } }] } },
    { where: "sshKey=x" },
    { where: '{"ssh\\u004bey":{"contains":"secret-"}}' },
    { sort: { sshKey: "ASC" } },
    { sort: "sshKey ASC" },
  ])
    for (const path of ["repositories", "repositories/count"])
      assert.equal((await call("GET", path, { as: USER_MANAGER, query })).status, 403, `${path} ${JSON.stringify(query)}`);
  assert.equal((await call("GET", "repositories/sum/sshKey", { as: USER_MANAGER })).status, 403);
  assert.equal((await call("GET", "repositories", { as: USER_MANAGER, query: { where: { name: "r" } } })).status, 200);
});

test("a visitor sees a profile without its WiFi password, SIM PIN and build script", async () => {
  const made = await profile();
  const device = await createDevice({ profile: made.id });
  for (const path of ["deviceprofiles", `deviceprofiles/${made.id}`, `devices/details/${device.identity}`, "deviceprofiles/stream", "deviceprofiles/stream-batch/5"]) {
    const { text } = await call("GET", path, { as: VISITOR });
    // The quotes matter: a random id can hold these four digits too.
    assert.ok(!text.includes(WIFI) && !text.includes('"4321"'), path);
  }
  const { json } = await call("GET", `devices/details/${device.identity}`, { as: VISITOR });
  assert.equal(json.device.id, device.id);
  assert.equal(json.deviceType.name, "p");
  assert.equal((await call("GET", "deviceprofiles", { as: VISITOR, query: { where: { script: { contains: "secret" } } } })).status, 403);
  assert.equal((await call("GET", "deviceprofiles", { as: VISITOR, query: { sort: { name: "ASC" } } })).status, 200);
});

test("a manager still gets the profile defaults the firmware form starts from", async () => {
  const made = await profile();
  const { json } = await call("GET", `deviceprofiles/${made.id}`, { as: MANAGER });
  assert.equal(json.defConfigSchema.wifi_pass, WIFI);
});

test("a forwarder secret never comes back, and a plain value still does", async () => {
  const add = (secret) =>
    call("POST", "parameters", { as: ADMIN, body: { name: "n", key: "k", value: "forwarder-value", secret, owner: randomUUID(), ownedBy: "integration" } });
  const [hidden, plain] = [(await add(true)).json, (await add(false)).json];
  const [row] = await sql("select value, iv from parameter_value where id = $1", [hidden.id]);
  const list = await call("GET", "parameters", { as: ADMIN, query: { where: { id: [hidden.id, plain.id] } } });
  const removed = await call("DELETE", `parameters/${hidden.id}`, { as: ADMIN });
  for (const text of [JSON.stringify(hidden), list.text, removed.text])
    assert.ok(!text.includes(row.value) && !text.includes(row.iv));
  assert.equal(list.json.find((p) => p.id === plain.id).value, "forwarder-value");
});

test("the sort field of a raw stream isn't open to a database command", async () => {
  const query = { sort: { "(select pg_sleep(1))::text": "ASC" }, limit: "1" };
  for (const as of [VISITOR, MANAGER, USER_MANAGER]) {
    const start = Date.now();
    const { status } = await call("GET", "deviceprofiles/stream", { as, query });
    assert.ok(Date.now() - start < 900, "the command ran");
    assert.equal(status, 403);
  }
});

test("a visitor's message history leaves out the commands that managers sent", async () => {
  const { identity } = await createDevice();
  const pin = "sim-secret-4321";
  const reading = `Hy/Post/Reading/${identity}`;
  const commands = [`Hy/Post/Function/${identity}/setApn/1`, `Hy/Post/Function/Result/${identity}`, `Hy/Post/Variable/${identity}/pin/2`];
  for (const topic of [reading, ...commands]) await deviceMessage(topic, JSON.stringify({ device: identity, payload: { pin } }));
  // They are stored a moment after they arrive.
  for (let i = 0; i < 100; i++) {
    if ((await sql("select count(*)::int as n from device_streams where device = $1", [identity]))[0].n === 4) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const list = async (as, where) => {
    const query = { where, sort: { createdAt: "DESC" }, limit: "50" };
    const [found, count] = [await call("GET", "streams", { as, query }), await call("GET", "streams/count", { as, query: { where } })];
    assert.deepEqual([found.status, count.status], [200, 200], found.text + count.text);
    return { topics: found.json.map((r) => r.topic).sort(), count: Number(count.text) };
  };
  assert.deepEqual(await list(MANAGER, { device: identity }), { topics: [...commands, reading].sort(), count: 4 });
  assert.deepEqual(await list(VISITOR, { device: identity }), { topics: [reading], count: 1 }, "the count matches, so paging works");
  for (const where of [
    { device: identity, topic: { contains: "Function" } },
    { topic: commands[0] },
    { or: [{ topic: commands[0] }, { topic: { contains: `Variable/${identity}` } }] },
    { device: identity, topic: { or: [{ contains: "Function" }, { contains: "Variable" }] } },
  ]) {
    assert.deepEqual(await list(VISITOR, where), { topics: [], count: 0 }, JSON.stringify(where));
    assert.ok((await list(MANAGER, where)).count, JSON.stringify(where));
  }
  assert.ok((await list(VISITOR, {})).topics.every((t) => !/Post\/(Function|Variable)/.test(t)));
});

test("a failed save doesn't send the record back", async () => {
  const made = await repository();
  for (const [method, path, body] of [
    ["PUT", `repositories/${made.id}`, { name: null }],
    ["PUT", "repositories", { query: { id: made.id }, update: { name: null } }],
    ["POST", "repositories", { name: null, sshKey: SSH }],
    ["PUT", `repositories/${made.id}`, { sshKey: SSH, name: null }],
  ]) {
    const res = await call(method, path, { as: ADMIN, body });
    assert.equal(res.status, 500, `${method} ${path}`);
    assert.ok(!res.text.includes(SSH), `${method} ${path}`);
    assert.ok(!/select|insert|update|at .*\.[jt]s/i.test(res.text), res.text.slice(0, 200));
  }
});
