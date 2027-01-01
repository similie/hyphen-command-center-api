import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readPackage } from "../src/services/firmware/package.ts";
import {
  ownAddress,
  ownArea,
  ownRecord,
  settingsOverTheAir,
  valuesInScript,
} from "../src/services/firmware/own-part.ts";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const makeKey = () =>
  generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const [daily, spare, stranger] = [makeKey(), makeKey(), makeKey()];
const TRUSTED = [daily.publicKey, spare.publicKey];

/** As tools/firmware/firmware.py of HyphenOS does it. */
const pack = ({ key = daily, files = {}, line = (text) => text, parts = (text) => text } = {}) => {
  const all = { "bootloader.bin": "boot", "partitions.bin": "table", "firmware.bin": "the firmware", ...files };
  const places = { "bootloader.bin": 0x1000, "partitions.bin": 0x8000, "firmware.bin": 0x10000 };
  const list = parts(
    Object.entries(places).map(([n, at]) => `${at} ${all[n].length} ${sha(all[n])} ${n}\n`).join(""),
  );
  const app = all["firmware.bin"];
  const signed = line(`hyphen-firmware-1 hyphen-os 0.2.0 t-pcie-sim7600 ${app.length} ${sha(app)} ${sha(list)}`);
  return {
    signed,
    signature: sign("sha256", Buffer.from(signed), key.privateKey).toString("base64"),
    parts: list,
    files: Object.fromEntries(Object.entries(all).map(([n, d]) => [n, Buffer.from(d).toString("base64")])),
  };
};
const read = (file) => readPackage(typeof file === "string" ? file : JSON.stringify(file), TRUSTED);

describe("a file with firmware", () => {
  test("is taken when one of the trusted keys signed it", () => {
    const made = read(pack());
    assert.equal(made.software, "hyphen-os");
    assert.equal(made.version, "0.2.0");
    assert.equal(made.board, "t-pcie-sim7600");
    assert.equal(made.size, 12);
    assert.deepEqual(
      made.parts.map(({ address, name, data }) => [address, name, data.toString()]),
      [[0x1000, "bootloader.bin", "boot"], [0x8000, "partitions.bin", "table"], [0x10000, "firmware.bin", "the firmware"]],
    );
    const other = read(pack({ key: spare }));
    assert.equal(other.version, "0.2.0");
    assert.notEqual(other.key, made.key, "it says which key it was");
  });

  test("is refused when anybody else signed it, or nobody", () => {
    const trust = /isn't signed with a key/;
    assert.throws(() => read(pack({ key: stranger })), trust);
    assert.throws(() => read({ ...pack(), signature: "" }), trust);
    assert.throws(() => read({ ...pack(), signature: "AAAA" }), trust);
    assert.throws(() => readPackage(JSON.stringify(pack()), []), trust);
    const changed = pack();
    changed.signed = changed.signed.replace("0.2.0", "0.3.0");
    assert.throws(() => read(changed), trust);
  });

  test("is refused when a part was changed, left out or swapped", () => {
    const file = pack();
    const evil = Buffer.from("evil firmware").toString("base64");
    assert.throws(() => read({ ...file, files: { ...file.files, "firmware.bin": evil } }), /firmware\.bin was changed/);
    assert.throws(() => read({ ...file, files: { ...file.files, "bootloader.bin": evil } }), /bootloader\.bin was changed/);
    assert.throws(() => read({ ...file, files: {} }), /it has no bootloader\.bin/);
    assert.throws(() => read({ ...file, parts: file.parts.replace("4096", "8192") }), /list of its parts was changed/);
  });

  test("is refused when our key signed something else", () => {
    assert.throws(() => read(pack({ line: () => "hyphen-settings-1 hyphen-os 0.2.0" })), /for something else/);
    assert.throws(() => read(pack({ line: (text) => `${text} and more` })), /for something else/);
    assert.throws(() => read(pack({ line: (text) => `${text}\n` })), /for something else/);
    assert.throws(() => read(pack({ parts: (text) => text.replace("bootloader.bin", "../../etc/x") })), /makes no sense/);
  });

  test("is refused when it is no such file at all", () => {
    for (const text of ["", "{", "null", "[]", "5", '"x"', "{}", '{"signed":1}', '{"signed":"x"}']) {
      assert.throws(() => read(text), /This is no firmware file/, text);
    }
  });
});

describe("what belongs to one board", () => {
  test("has the same bytes as HyphenConnect writes", () => {
    // test_the_bytes_of_a_record in HyphenConnect expects the same.
    const record = ownRecord([["id", "a1"], ["sim_pin", ""]]);
    const [head, sum, entries] = [record.subarray(0, 16), record.readUInt32LE(16), record.subarray(20)];
    assert.equal(head.toString("latin1"), "HyphenOw\x01\0\0\0\x17\0\0\0");
    assert.equal(entries.toString("latin1"), "id\0\x02\0\0\0a1\0sim_pin\0\0\0\0\0\0");
    assert.equal(sum, 0xc475289b);
  });

  test("is there twice, and counts bytes, not letters", () => {
    const values = [["id", "a1"], ["wifi_ssid", "Café 日本"]];
    const area = ownArea(values);
    assert.equal(area.length, 0x8000);
    const record = ownRecord(values);
    for (const at of [0, 0x4000]) assert.deepEqual(area.subarray(at, at + record.length), record);
    assert.equal(area[record.length], 0xff);
    assert.ok(record.includes(Buffer.concat([Buffer.from("wifi_ssid\0"), Buffer.from([12, 0, 0, 0])])));
    assert.equal(ownArea([["cert", "x".repeat(0x4000)]]), undefined);
  });

  test("goes to the end of the file area, in the old and in the new table", () => {
    const row = (type, kind, at, size) => {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt16LE(0x50aa, 0);
      bytes.set([type, kind], 2);
      bytes.writeUInt32LE(at, 4);
      bytes.writeUInt32LE(size, 8);
      return bytes;
    };
    const table = (at, size) =>
      Buffer.concat([row(1, 2, 0x9000, 0x5000), row(0, 0x10, 0x10000, 0x3c0000), row(1, 0x82, at, size), Buffer.alloc(64, 0xff)]);
    assert.equal(ownAddress(table(0x790000, 0x870000)), 0xff8000);
    assert.equal(ownAddress(table(0xb10000, 0x3e0000)), 0xee8000);
    assert.equal(ownAddress(table(0xb10000, 0x4000)), undefined);
    assert.equal(ownAddress(Buffer.alloc(0)), undefined);
  });

  const SCRIPT = [
    "[env:esp32dev]",
    "build_flags =",
    ' -D CELLULAR_APN=\\"{config.apn}\\" ; the one of the SIM card',
    ' ; -D GSM_SIM_PIN=\\"9999\\"',
    ' -D DEVICE_PUBLIC_ID=\\"{device.identity}\\"',
    " -D CONNECTION_TYPE={config.connection_type}",
    " -D MQTT_IOT_PORT=8883 -D LED_PIN=14",
    ' -D DEFAULT_WIFI_SSID=\\"{config.network}\\"',
    ' -D HYPHEN_WSS_PATH=\\"/a path/{config.place}\\"',
    ' -D MQTT_TOPIC_BASE=\\"\\"',
    " -DHYPHEN_WIFI_AP_ENABLE=1",
  ].join("\n");

  test("is found in the script of the profile", () => {
    assert.deepEqual(Object.fromEntries(valuesInScript(SCRIPT)), {
      apn: "{config.apn}",
      connection: "{config.connection_type}",
      port: "8883",
      wifi_ssid: "{config.network}",
      wss_path: "/a path/{config.place}",
      topics: "",
      ap: "1",
    });
  });

  test("only what a board can go back from changes over the air", () => {
    assert.deepEqual(settingsOverTheAir(SCRIPT), {
      apn: "apn",
      connection_type: "connection",
      network: "wifi_ssid",
    });
    assert.deepEqual(
      settingsOverTheAir('-D GSM_SIM_PIN=\\"{config.pin}\\" -D MQTT_IOT_ENDPOINT=\\"{config.server}\\"'),
      {},
    );
  });
});
