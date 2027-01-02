// A device that was asked where it is says so in its heartbeats.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, call, deviceMessage, make, onlineDevice, sql, takeCalls, until } from "./support/api.mjs";
import { use } from "./support/agents.mjs";
import { read } from "./support/apps.mjs";

const { ADMIN, MANAGER, VISITOR } = ROLE;
const now = () => Math.floor(Date.now() / 1000);
const HERE = { lat: -1.234567, lng: 120.345678, alt: 149, sat: 23, hdop: 0.6 };

/** The heartbeat, once everything that it causes has happened. */
const beat = async (device, gps) => {
  const mark = randomUUID();
  const topic = `Hy/Post/Heartbeat/${device.identity}`;
  await deviceMessage(topic, JSON.stringify({ device: device.identity, sys: { mark, ...(gps !== undefined && { gps }) } }));
  await until("the heartbeat is stored", async () => (await sql("select 1 from heartbeat where sys->>'mark' = $1", [mark])).length);
  await new Promise((r) => setTimeout(r, 60));
};
const of = async (device) => (await sql("select lat, lng, meta from device where id = $1", [device.id]))[0];
const put = (device, body) => call("PUT", `devices/${device.id}`, { as: ADMIN, body });
/** The same as the page of a device does it. */
const edit = (device, body) => call("PUT", "devices", { as: MANAGER, body: { query: { id: device.id }, update: body } });
const height = async (device) => (await sql("select elevation from device where id = $1", [device.id]))[0].elevation;
const walk = async (device, steps) => {
  for (const [what, step, expected] of steps) {
    const answer = await step();
    if (answer) assert.equal(answer.status, 200, `${what}: ${answer.text}`);
    assert.equal(await height(device), expected, what);
  }
};
/** So many metres to the north. */
const north = (metres) => ({ ...HERE, lat: HERE.lat + metres / 111_320 });

describe("where a device is", () => {
  test("is saved with how good it is, and nothing else of the device changes", async () => {
    const device = await onlineDevice({ lat: 1, lng: 2, meta: { mainReading: "level" } });
    await beat(device);
    assert.deepEqual(await of(device), { lat: 1, lng: 2, meta: { mainReading: "level" } }, "a usual heartbeat");
    const gps = { at: now() - 5, ...HERE };
    await beat(device, gps);
    assert.deepEqual(await of(device), { lat: HERE.lat, lng: HERE.lng, meta: { mainReading: "level", position: gps } });
    const seen = (await call("GET", "devices/latest", { as: VISITOR, query: { device: device.id } })).json;
    const [{ device: shown }] = Array.isArray(seen) ? seen : [seen];
    assert.deepEqual([shown.lat, shown.lng], [HERE.lat, HERE.lng]);
  });

  test("counts once, so a place that somebody writes down afterwards stays", async () => {
    const device = await onlineDevice();
    const gps = { at: now() - 60, ...HERE };
    await beat(device, gps);
    await put(device, { lat: 5, lng: 6 });
    await beat(device, gps);
    await beat(device, { ...gps, at: gps.at - 1000, lat: 7 });
    const kept = await of(device);
    assert.deepEqual([kept.lat, kept.lng], [5, 6]);
    await beat(device, { ...gps, at: now(), lat: 8 });
    assert.equal((await of(device)).lat, 8, "it looked again");
  });

  test("stays as it was when the device found nothing, or says something impossible", async () => {
    const device = await onlineDevice({ lat: 1, lng: 2 });
    const at = now();
    for (const gps of [
      { at, found: false }, null, "here", [], 5,
      { at, lat: 91, lng: 0 }, { at, lat: 1, lng: 181 }, { at, lat: "1", lng: "2" }, { at, lat: 0, lng: 0 }, { at, lat: 3 },
      { lat: 3, lng: 4 }, { at: 0, lat: 3, lng: 4 }, { at: at + 7200, lat: 3, lng: 4 }, { at: 315964800, lat: 3, lng: 4 }, { at: "1; drop", lat: 3, lng: 4 },
    ]) {
      await beat(device, gps);
      assert.deepEqual(await of(device), { lat: 1, lng: 2, meta: {} }, JSON.stringify(gps));
    }
  });

  test("comes with its elevation everywhere, until somebody moves it", async () => {
    const site = await make("sites", { name: `Hill ${randomUUID()}`, timezone: "America/Bogota" });
    const device = await onlineDevice({ name: `Peak ${randomUUID()}`, site: site.id });
    const all = async () => {
      const [found] = (await read("devices", { site: site.id })).items;
      const [named] = (await use("find_devices", { text: device.name })).devices;
      const one = (await call("GET", `devices/${device.id}`, { as: VISITOR })).json;
      const listed = (await call("GET", "devices", { as: VISITOR })).json.find(({ id }) => id === device.id);
      const [latest] = (await call("GET", "devices/latest", { as: VISITOR, query: { device: device.id } })).json;
      const places = [found, named, one, listed, latest.device].map(({ lat, lng }) => [lat, lng].map((value) => value?.toFixed(5)));
      assert.equal(new Set(places.map(String)).size, 1, `the same place for everybody: ${places.join(" ")}`);
      assert.deepEqual([one.elevation, listed.elevation, latest.device.elevation], Array(3).fill(found.elevation));
      return [found.elevation, named.elevation_m];
    };
    assert.deepEqual(await all(), [null, undefined]);
    await beat(device, { at: now(), ...HERE });
    assert.deepEqual(await all(), [149, 149]);
    await put(device, { lat: 5 });
    assert.deepEqual(await all(), [null, undefined], "it was measured somewhere else");
  });

  test("keeps an elevation that somebody typed in, also when the device looks again", async () => {
    const device = await onlineDevice({ lat: 1, lng: 2 });
    const at = now();
    await walk(device, [
      ["typed in", () => put(device, { elevation: 152.35 }), 152.35],
      ["the device looks", () => beat(device, { at: at - 50, ...HERE }), 152.35],
      ["somebody moves it", () => put(device, { lat: 5, lng: 6 }), 152.35],
      ["somebody empties it", () => put(device, { elevation: null }), null],
      ["the same heartbeat again", () => beat(device, { at: at - 50, ...HERE }), null],
      ["the device looks", () => beat(device, { at: at - 40, ...HERE, alt: 148.7 }), 148.7],
      ["it looks again", () => beat(device, { at: at - 30, ...HERE, alt: 150 }), 150],
      ["somebody writes the same place", () => put(device, { lat: HERE.lat, lng: HERE.lng, notes: "On the roof" }), 150],
      ["it hears few satellites at the same place", () => beat(device, { at: at - 25, ...north(30), sat: 9 }), 150],
      ["it hears few satellites somewhere else", () => beat(device, { at: at - 20, ...north(110), sat: 9 }), null],
      ["it looks outdoors", () => beat(device, { at: at - 10, ...HERE }), 149],
      ["somebody moves it and knows how high", () => put(device, { lat: 5, lng: 6, elevation: 0 }), 0],
      ["it looks once more", () => beat(device, { at, ...HERE }), 0],
    ]);
    assert.equal((await of(device)).meta.position.alt, 149, "what GPS measured is still known");
  });

  test("refuses an elevation that can't be", async () => {
    const device = await onlineDevice({ elevation: 12.5 });
    for (const elevation of ["high", "12", 10001, -12001, true, {}]) {
      const answer = await put(device, { elevation });
      assert.equal(answer.status, 400, JSON.stringify(elevation));
      assert.match(answer.text, /elevation must be a number of metres/);
    }
    assert.equal((await call("GET", `devices/${device.id}`, { as: ADMIN })).json.elevation, 12.5);
  });

  test("with few satellites it can be far off, so it waits until somebody accepts it", async () => {
    const device = await onlineDevice();
    const at = now();
    const { alt, ...rest } = HERE;
    const position = async () => (await of(device)).meta.position;
    await beat(device, { at: at - 60, ...HERE, sat: 15 });
    assert.deepEqual(await position(), { at: at - 60, ...rest, sat: 15, rough: alt });
    assert.equal(await height(device), null);
    await walk(device, [
      ["somebody accepts it", () => edit(device, { elevation: alt }), alt],
      ["the same heartbeat again", () => beat(device, { at: at - 60, ...HERE, sat: 15 }), alt],
      ["it looks again with few", () => beat(device, { at: at - 50, ...north(-20), alt: 163, sat: 13 }), alt],
    ]);
    assert.deepEqual([(await position()).alt, (await position()).rough], [alt, undefined], "one is enough");
    await walk(device, [
      ["it hears enough", () => beat(device, { at: at - 40, ...HERE, alt: 152, sat: 16 }), 152],
      ["it is somewhere else, with few", () => beat(device, { at: at - 30, ...north(500), alt: 90, sat: 12 }), null],
      ["somebody accepts that", () => edit(device, { elevation: 90 }), 90],
      ["it is somewhere else again", () => beat(device, { at: at - 20, ...HERE, alt: 148, sat: 12 }), null],
      ["somebody knows better", () => edit(device, { elevation: 150.5 }), 150.5],
      ["it looks with few", () => beat(device, { at: at - 10, ...HERE, alt: 140, sat: 12 }), 150.5],
      ["and with enough", () => beat(device, { at, ...HERE, sat: 20 }), 150.5],
    ]);
    const other = await onlineDevice();
    await beat(other, { at, ...HERE, sat: 3 });
    assert.equal((await of(other)).meta.position.rough, undefined, "three say nothing about the height");
  });

  test("an elevation by GPS only counts where it was measured, however somebody moves the device", async () => {
    for (const change of [put, edit]) {
      for (const sat of [20, 13]) {
        const device = await onlineDevice();
        await beat(device, { at: now(), ...HERE, sat });
        if (sat < 16) await edit(device, { elevation: HERE.alt });
        assert.equal((await change(device, { notes: "On the roof" })).status, 200);
        assert.equal(await height(device), HERE.alt);
        const moved = await change(device, { lat: 5, lng: 6 });
        assert.equal(moved.status, 200, moved.text);
        const [answer] = [moved.json].flat();
        assert.deepEqual([answer.lat, answer.elevation, await height(device)], [5, null, null], `${change.name} ${sat}`);
      }
    }
  });

  test("is there without details that make no sense", async () => {
    const device = await onlineDevice();
    const at = now();
    await beat(device, { at, ...HERE, sat: "many", hdop: 1e9, alt: 12, more: "x".repeat(50) });
    assert.deepEqual((await of(device)).meta.position, { at, lat: HERE.lat, lng: HERE.lng });
  });

  test("somebody can ask for it, and reads why a device can't say", async () => {
    const device = await onlineDevice();
    await takeCalls();
    const ask = (as) => call("POST", "devicesconfig", { as, body: { identity: device.identity, actionType: "Function", actionName: "getPosition" } });
    assert.equal((await ask(VISITOR)).status, 403);
    const answers = { 1: [1, undefined], "-1": [-1, "The device has no modem, or uses WiFi only"], "-2": [-1, "The device is taking new firmware. Try again later"] };
    for (const [value, [state, reason]] of Object.entries(answers)) {
      const order = await ask(MANAGER);
      assert.equal(order.status, 200, order.text);
      const { id } = order.json;
      await deviceMessage(`Hy/Post/Function/Result/${device.identity}/getPosition/${id}`, JSON.stringify({ id: device.identity, request: id, value: Number(value) }));
      const row = await until("the answer is there", async () => (await sql("select state, meta from device_config where id = $1 and state <> 0", [id]))[0]);
      assert.deepEqual([row.state, row.meta.reason, row.meta.described], [state, reason, true]);
    }
  });
});
