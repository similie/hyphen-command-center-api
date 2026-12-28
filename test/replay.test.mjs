// The last 24 hours of the whole fleet, in half hours.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, createDevice, make, sql } from "./support/api.mjs";

const { VISITOR, GUEST, USER_MANAGER } = ROLE;
const HALF = 30 * 60;
const store = (device, secondsAgo, payload, topic = `Hy/Post/Reading/${device.identity}`) =>
  sql(
    `insert into device_streams (device, topic, payload, created_at, updated_at)
     values ($1, $2, convert_to($3, 'UTF8'), now() - ($4::float8 || ' seconds')::interval, now())`,
    [device.identity, topic, typeof payload === "string" ? payload : JSON.stringify(payload), secondsAgo],
  );
const get = (path, query, as = VISITOR) => call("GET", `devices/${path}`, { as, query });
const near = (value, wanted, what) => assert.ok(Math.abs(value - wanted) <= 5, `${what}: ${value} is not near ${wanted}`);

test("how long each device was silent, at every half hour of the last day", async () => {
  const [busy, gone, never] = [await createDevice(), await createDevice(), await createDevice()];
  await store(busy, 3 * 24 * 3600, {}); // long before
  await store(busy, 10 * HALF + 60, {});
  await store(busy, 2 * HALF + 100, {}, "Hy/Post/Heartbeat");
  await store(gone, 20 * HALF + 10, {});
  // Our own orders say nothing about the device.
  await store(gone, 600, "", `Hy/Post/Function/${gone.identity}/reboot/1`);
  await store(gone, 600, "", `Hy/Config/${gone.identity}/Time`);
  await store(gone, 5 * HALF + 10, { value: 1 }, `Hy/Post/Function/Result/${gone.identity}/reboot/1`);
  const res = await get("heard");
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const { moments, devices } = res.json;
  assert.equal(moments.length, 49);
  assert.equal(moments.at(-1) - moments[0], 24 * 3600_000);
  assert.ok(moments.every((at, i) => !i || at - moments[i - 1] === HALF * 1000));
  const of = (device) => devices[device.id];
  assert.equal(of(busy).length, 49);
  near(of(busy)[0], 3 * 24 * 3600 - 48 * HALF, "a day ago");
  near(of(busy)[38], 60, "ten steps before now");
  near(of(busy)[39], 60 + HALF, "nine steps before now");
  near(of(busy)[48], 2 * HALF + 100, "now");
  assert.equal(of(gone)[20], null, "nobody had heard it yet");
  near(of(gone)[42], 14 * HALF + 10, "before its answer");
  near(of(gone)[48], 5 * HALF + 10, "an answer comes from the device");
  assert.deepEqual([...new Set(of(never))], [null]);
});

test("one highlight at every half hour, only with the values it needs", async () => {
  const profile = await make("deviceprofiles", { name: `P ${randomUUID()}` }, USER_MANAGER);
  const [device, other] = [await createDevice({ profile: profile.id }), await createDevice()];
  const highlight = await make("highlights", { name: `Rain ${randomUUID().slice(0, 8)}`, sources: [{ profile: profile.id, key: "pre" }, { profile: profile.id, key: "air.rain" }], onMap: true }, USER_MANAGER);
  await store(device, 4 * HALF + 60, { payload: { pre: 1.5, pre_1: 3, pressure: 9, secret: "x" }, date: 5 });
  await store(device, 2 * HALF + 60, { air: { rain: 7, t: 3 }, pre: null });
  await store(device, HALF + 60, { payload: { pre: 99 } }, `Hy/Post/Maintain/${device.identity}`);
  await store(device, 60, { value: 1, pre: 5 }, `Hy/Post/Function/Result/${device.identity}/x/1`);
  // Some devices send each sensor in a message of its own.
  await store(device, 40, { payload: { bat: 88 } });
  await store(device, 30, "not JSON");
  await store(other, 60, { payload: { pre: 4 } });
  const res = await get("measured", { highlight: highlight.id });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  const { moments, devices } = res.json;
  const mine = devices[device.id];
  assert.deepEqual([moments.length, mine.length], [49, 49]);
  assert.equal(mine[43], null);
  near(mine[44].ago, 60, "its age");
  assert.deepEqual(mine[44].values, { pre: 1.5, pre_1: 3 });
  near(mine[45].ago, 60 + HALF, "the same one, later");
  assert.deepEqual(mine[46].values, { "air.rain": 7, pre: null });
  assert.deepEqual(mine[47].values, { "air.rain": 7, pre: null }, "what a device marks as maintenance doesn't count");
  assert.deepEqual(mine[48].values, { "air.rain": 7, pre: null });
  near(mine[48].ago, 2 * HALF + 60, "it says how old it is");
  assert.ok(!res.text.includes("secret"));
  assert.deepEqual(Object.keys(devices), [device.id], "only devices that the highlight is about");
});

test("the replay is for people who may see devices, and asks for something that exists", async () => {
  assert.equal((await get("heard", {}, GUEST)).status, 403);
  assert.equal((await get("measured", {}, GUEST)).status, 403);
  assert.equal((await get("measured", {})).status, 400);
  assert.equal((await get("measured", { highlight: "x" })).status, 400);
  assert.equal((await get("measured", { highlight: randomUUID() })).status, 404);
});

test("a highlight says whether it is offered as a map layer", async () => {
  const all = (await call("GET", "highlights", { as: VISITOR })).json;
  assert.deepEqual(all.filter((h) => h.onMap && h.sources.some((s) => s.sensor)).map((h) => h.name).sort(), ["Air temperature", "Rain"]);
  const made = await make("highlights", { name: `Level ${randomUUID().slice(0, 8)}`, sources: [] }, USER_MANAGER);
  assert.equal(made.onMap, false);
  const change = (onMap) => call("PUT", `highlights/${made.id}`, { as: USER_MANAGER, body: { onMap } });
  assert.equal((await change(true)).json.onMap, true);
  assert.equal((await change("yes")).status, 400);
});
