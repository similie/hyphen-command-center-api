import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, takeCalls } from "./support/api.mjs";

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
  const { identity } = await createDevice();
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
