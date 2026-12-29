// Redis restarts now and then. The API has to carry on by itself.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { ROLE, call, createDevice, deviceMessage, sql, stack } from "./support/api.mjs";

const redis = (what) => fetch(`${stack.redisDoor}/${what}`);
after(() => redis("open"));

test("while Redis is away the API says so soon, and loses no message", async () => {
  const device = await createDevice();
  const ask = () => call("GET", `devices/${device.id}`, { as: ROLE.VISITOR });
  assert.equal((await ask()).status, 200);

  await redis("shut");
  const start = Date.now();
  assert.equal((await ask()).status, 503);
  assert.ok(Date.now() - start < 4500, "it doesn't wait forever");
  const sent = deviceMessage(
    `Hy/Post/Reading/${device.identity}`,
    JSON.stringify({ payload: { t: 21 } }),
  );

  await redis("open");
  await sent;
  let stored = [];
  for (let i = 0; i < 50 && !stored.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    stored = await sql(`select id from device_streams where device = $1`, [device.identity]);
  }
  assert.equal(stored.length, 1, "the message came in after all");
  assert.equal((await ask()).status, 200);
});
