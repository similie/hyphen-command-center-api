import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, onlineDevice, takeCalls } from "./support/api.mjs";

const { MANAGER, ADMIN } = ROLE;
const published = async () => (await takeCalls()).filter((c) => c.what === "published").map((c) => c.detail);

test("a manager can send a message to a device they manage", async () => {
  const { identity } = await createDevice();
  await takeCalls();
  for (const topic of [`Hy/Config/${identity}/Time`, `Hy/Post/Function/${identity}/restart/123`]) {
    assert.equal((await call("POST", "devicesconfig/publish", { as: MANAGER, body: { topic, message: "m" } })).status, 200, topic);
    assert.deepEqual(await published(), [{ topic, message: "m" }]);
  }
});

test("a message to anything else is refused, whoever sends it", async () => {
  const { identity } = await createDevice();
  await takeCalls();
  for (const topic of [
    "Hy/Config/all",
    `Hy/Config/${randomUUID()}/Time`,
    `Hy/Config/x${identity}/Time`,
    `$aws/things/${identity}/shadow/update`,
    `Hy/+/${identity}`,
    `Hy/${identity}/#`,
    `Hy/${identity}\u0000`,
    [`Hy/${identity}`],
    { includes: 1 },
  ])
    for (const as of [MANAGER, ADMIN]) {
      const res = await call("POST", "devicesconfig/publish", { as, body: { topic, message: "m" } });
      assert.ok([400, 403].includes(res.status), `${JSON.stringify(topic)} -> ${res.status}`);
    }
  assert.deepEqual(await published(), []);
});

test("a function call goes to a device that exists, and nowhere else", async () => {
  const { identity } = await onlineDevice();
  await takeCalls();
  const send = (body) => call("POST", "devicesconfig", { as: MANAGER, body: { state: 0, actionType: "Function", actionName: "restart", data: "1", ...body } });
  const ok = await send({ identity });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(await published(), [{ topic: `Hy/Post/Function/${identity}/restart/${ok.json.id}`, message: "1" }]);
  for (const body of [
    { identity: randomUUID() },
    { identity: `x/../${identity}` },
    { identity, actionName: "a/b" },
    { identity, actionName: "#" },
    { identity, actionType: "Function/other" },
    { identity: undefined },
  ]) {
    const res = await send(body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status}`);
  }
  assert.deepEqual(await published(), []);
});

test("a device's identity is an id, not a piece of an address", async () => {
  const device = await createDevice();
  const add = (identity) => call("POST", "devices", { as: MANAGER, body: { name: "n", identity } });
  for (const identity of ["Hy", "hy", "Post", "Function", "Config", "a/b", "../x", "a b", "a\nb", "+", "#", "$aws", "", "a`id`", '"', 5, ["Hy"], { a: 1 }]) {
    for (const [method, path, body] of [
      ["POST", "devices", { name: "n", identity }],
      ["POST", "devices/seek", { criteria: { identity: randomUUID() }, initialValues: { name: "n", identity } }],
      ["PUT", `devices/${device.id}`, { identity }],
      ["PUT", "devices", { query: { id: device.id }, update: { identity } }],
    ])
      assert.equal((await call(method, path, { as: MANAGER, body })).status, 400, `${method} ${path} ${JSON.stringify(identity)}`);
  }
  for (const identity of [randomUUID(), "A4:CF:12:0B:3D:9E", randomUUID().replaceAll("-", ""), `river-station_${Date.now()}`]) assert.equal((await add(identity)).json?.identity, identity);
  assert.ok((await call("POST", "devices", { as: MANAGER, body: { name: "n" } })).json.identity, "one is made up when it is left out");
  const saved = await call("PUT", `devices/${device.id}`, { as: MANAGER, body: { ...device, name: "renamed" } });
  assert.equal(saved.json.name, "renamed", "the form sends the identity back");
});
