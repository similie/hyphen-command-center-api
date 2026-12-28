import { test } from "node:test";
import assert from "node:assert/strict";
import { ROLE, call, createDevice, reading, sql } from "./support/api.mjs";

const { VISITOR, GUEST } = ROLE;
const day = (query, as = VISITOR) => call("GET", "devices/readings", { as, query });
const store = (device, count, every, topic = "Reading") =>
  sql(
    `insert into device_streams (device, topic, payload, created_at, updated_at)
     select $1, $2, convert_to('{"payload":{"n":' || i || '}}', 'UTF8'), now() - (i * $4::float8 || ' seconds')::interval, now() from generate_series(0, $3::int - 1) as i`,
    [device.identity, `Hy/Post/${topic}/${device.identity}`, count, every],
  );

test("a whole day of readings of a device that reports every minute", async () => {
  const device = await createDevice();
  await store(device, 1600, 60); // a bit more than a day
  await store(device, 50, 600, "Heartbeat");
  await store(device, 5, 600, "Function");
  const res = await day({ device: device.id });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const { from, to, messages, complete } = res.json;
  assert.equal(to - from, 24 * 3600_000);
  assert.equal(complete, true);
  assert.ok(Math.abs(messages.length - 1440) <= 1, String(messages.length));
  assert.ok(messages[0].at < messages[1].at, "the oldest first");
  assert.ok(messages[0].at - from < 61_000);
  assert.deepEqual(messages.at(-1).content, { payload: { n: 0 } });
});

test("a device that sends more than the page can draw gets the newest part, and the answer says so", async () => {
  const device = await createDevice();
  await store(device, 5200, 10);
  const { messages, complete } = (await day({ device: device.id })).json;
  assert.equal(complete, false);
  assert.equal(messages.length, 5000);
  assert.deepEqual(messages.at(-1).content, { payload: { n: 0 } });
});

test("readings marked as maintenance are readings too, and say so", async () => {
  const device = await createDevice();
  await reading(device.identity, { payload: { t: 1 } });
  await reading(device.identity, { payload: { t: -9999 } }, `Hy/Post/Maintain/${device.identity}`);
  const { messages } = (await day({ device: device.id })).json;
  assert.deepEqual(messages.map((m) => [m.content.payload.t, !!m.maintenance]), [[1, false], [-9999, true]]);
  const [latest] = (await call("GET", "devices/latest", { as: VISITOR, query: { device: device.id } })).json;
  assert.deepEqual([latest.message.content.payload.t, latest.message.maintenance], [-9999, true]);
});

test("what isn't JSON has no content, and an unknown device is refused", async () => {
  const device = await createDevice();
  await sql(`insert into device_streams (device, topic, payload, created_at, updated_at) values ($1, 'Hy/x', convert_to('hello', 'UTF8'), now(), now())`, [device.identity]);
  assert.equal((await day({ device: device.id })).json.messages[0].content, null);
  assert.equal((await day({ device: "x" })).status, 400);
  assert.equal((await day({})).status, 400);
  assert.equal((await day({ device: crypto.randomUUID() })).status, 404);
  assert.equal((await day({ device: device.id }, GUEST)).status, 403);
});
