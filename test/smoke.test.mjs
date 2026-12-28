import test from "node:test";
import assert from "node:assert/strict";
import { ROLE, call, createDevice, routes, takeCalls } from "./support/api.mjs";

test("the API starts on an empty database and an admin can add a device", async () => {
  assert.ok((await routes()).length > 100);
  const device = await createDevice();
  const list = await call("GET", "devices", { as: ROLE.ADMIN });
  assert.equal(list.status, 200);
  assert.ok(list.json.some((d) => d.id === device.id));
  assert.ok((await takeCalls()).some((c) => c.what === "certificate made" && c.detail === device.identity));
});

test("a request without a session is refused", async () => {
  assert.equal((await call("GET", "devices")).status, 401);
});
