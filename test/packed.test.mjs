import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { textOf } from "../src/services/packed.ts";
import { createDevice, deviceBytes, sql, until } from "./support/api.mjs";

// Made by ArduinoJson 7.4.3 with the steps of HyphenClass::deliver() in HyphenOS.
const READING = '{"device":"0a1b2c3d4e5f60718293a4b5","target":18,"date":"2026-12-30T19:33:48+0800","__id":"p1_IySz711G2QRgQKiE","payload":{"bat":null,"sol":0,"ws":0.02,"wd":261.4,"t":24.1,"a_p":2.32,"p":99.49,"h":0.776,"y":68.6,"wse":-0.02}}';
const PACKED_READING =
  "85a6646576696365b8306131623263336434653566363037313832393361346235a674617267657412a464617465b8323032362d31322d" +
  "33305431393a33333a34382b30383030a45f5f6964b370315f4979537a3731314732515267514b6945a77061796c6f61648aa3626174c0" +
  "a3736f6c00a27773ca3ca3d70aa27764ca4382b333a174ca41c0cccda3615f70ca40147ae1a170ca42c6fae1a168ca3f46a7efa179ca42" +
  "893333a3777365cabca3d70a";
const VALUES = '{"unix":1798630190,"most":4294967295,"least":-2147483648,"huge":1234567890123,"byte":200,"minus":-5,"small":0.0000012,"lat":-8.556856,"lng":125.560314,"long":123.456789012,"list":[1,2.5,true,false,null,"30 °C",[],{}],"__proto__":{"a":1}}';
const PACKED_VALUES =
  "8ca4756e6978ce6b34eb2ea46d6f7374ceffffffffa56c65617374d280000000a468756765cf0000011f71fb04cba462797465ccc8a56d" +
  "696e7573fba5736d616c6cca35a10fafa36c6174cbc0211d1c3ac929aaa36c6e67cb405f63dc2f405f6da46c6f6e67cb405edd3c07faed" +
  "95a46c6973749801ca40200000c3c2c0a6333020c2b0439080a95f5f70726f746f5f5f81a16101";

const from = (hex) => textOf(Buffer.from(hex, "hex"));

describe("packed messages", () => {
  test("say the same as the JSON that they were made of", () => {
    assert.equal(from(PACKED_READING), READING);
    assert.ok(PACKED_READING.length / 2 < READING.length * 0.8);
    assert.deepEqual(JSON.parse(from(PACKED_VALUES)), JSON.parse(VALUES));
  });

  test("numbers keep their digits", () => {
    // As ArduinoJson packs them, a little beside the right place.
    const sent = { 0.776: "ca3f46a7ef", 8.68: "ca410ae147", 261.4: "ca4382b333", "-0.02": "cabca3d70a", 0.000025: "ca37d1b717" };
    for (const [number, hex] of Object.entries(sent)) assert.equal(from(`91${hex}`), `[${number}]`);
    const [seven] = JSON.parse(from("91ca444eaca3"));
    assert.ok(Math.abs(seven - 826.6975) < 0.00015, "the seventh digit can be one off");
    assert.equal(from("93ca7fc00000ca00000000ca7f800000"), "[null,0,null]", "JSON has no NaN and no infinity");
  });

  test("may have the longer kinds of lengths too", () => {
    const long = "x".repeat(300);
    const [name, text] = ["a16b", `da012c${Buffer.from(long).toString("hex")}`];
    assert.equal(from(`de0001${name}${text}`), JSON.stringify({ k: long }));
    assert.equal(from(`df00000001${name}db00000001${"78"}`), '{"k":"x"}');
    assert.equal(from(`dc0002${"01"}${"c0"}`), "[1,null]");
    assert.equal(from(`dd00000001${"d9"}${"01"}${"78"}`), '["x"]');
  });

  test("text stays as it came, also when it isn't JSON", () => {
    for (const text of [READING, "", "1", "online", " {}", "[1, 2]", "°C", "ü", "ނިމުން"]) {
      assert.equal(textOf(Buffer.from(text)), text);
    }
  });

  test("what is broken is refused quickly, whatever it claims to be", () => {
    const broken = {
      "ends too early": PACKED_READING.slice(0, -2),
      "goes on after its end": `${PACKED_READING}00`,
      "a list of 33 million": `81a161${"dd01ffffff".repeat(200)}`,
      "an object of 4 thousand million": "dfffffffff",
      "lists in lists": "91".repeat(100_000),
      "a number as a name": "810101",
      "a date, which JSON has not": "81a161d6ff00000000",
      "bytes, which JSON has not": "81a161c40101",
      "a type that nobody uses": "81a161c1",
    };
    const start = performance.now();
    for (const [what, hex] of Object.entries(broken)) {
      assert.equal(from(hex), Buffer.from(hex, "hex").toString(), what);
    }
    assert.ok(performance.now() - start < 500);
  });

  test("are kept as JSON, and count once when they are sent again", async () => {
    const { identity } = await createDevice();
    // The device in the sample is as long as this one.
    const own = Buffer.from(identity.slice(0, 24).padEnd(24, "0")).toString("hex");
    const hex = PACKED_READING.replace(Buffer.from("0a1b2c3d4e5f60718293a4b5").toString("hex"), own);
    const kept = () => sql("select convert_from(payload, 'UTF8') as text from device_streams where device = $1", [identity]);
    await deviceBytes(`Hy/Post/Black/${identity}`, hex);
    await until("it is stored", async () => (await kept()).length);
    await deviceBytes(`Hy/Post/Black/${identity}`, hex);
    await deviceBytes(`Hy/Post/Register/${identity}`, Buffer.from(JSON.stringify({ id: identity, functions: [], variables: [] })).toString("hex"));
    await until("what came after is stored", async () => (await kept()).length > 1);
    const readings = (await kept()).map(({ text }) => JSON.parse(text)).filter(({ payload }) => payload);
    assert.equal(readings.length, 1);
    assert.deepEqual(readings[0].payload, JSON.parse(READING).payload);
  });
});
