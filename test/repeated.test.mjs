import { describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql, until } from "./support/api.mjs";
import { alone, at, deviceOf, one, publish, quiet, say, to, web } from "./support/flows.mjs";

const stored = async ({ identity }) =>
  (await sql("select count(*)::int as n from device_streams where device = $1", [identity]))[0].n;

describe("a reading that a device sends again", () => {
  alone("is stored once and goes through the flows once", async () => {
    const from = await one();
    const device = await deviceOf(from);
    const other = await deviceOf(await one());
    const flow = await publish([to(await web(), "/again")], { from });
    const reading = { __id: randomUUID(), payload: { t: 21 } };

    await say(device, reading);
    await until("it is stored", async () => (await stored(device)) === 1);
    await say(device, { ...reading, stale: true });
    await say(device, { ...reading, __id: randomUUID() });
    await say(other, reading);
    await until("the others are stored", async () => (await stored(device)) === 2 && (await stored(other)) === 1);
    await quiet(flow);
    assert.equal(at("/again").length, 2);
    assert.equal(await stored(device), 2);
  });

  alone("is only noticed when the device gave it an id", async () => {
    const device = await deviceOf(await one());
    for (const id of [undefined, "", 7, "x".repeat(101)]) {
      const before = await stored(device);
      for (let n = 1; n <= 2; n++) {
        await say(device, { __id: id, payload: { t: 21 } });
        await until("it is stored", async () => (await stored(device)) === before + n);
      }
    }
  });

  alone("isn't mistaken for what Hyphen says to the device", async () => {
    const device = await deviceOf(await one());
    for (let n = 1; n <= 2; n++) {
      await say(device, { __id: "same" }, `Hy/Post/Function/${device.identity}/other/${randomUUID()}`);
      await until("it is stored", async () => (await stored(device)) === n);
    }
  });
});
