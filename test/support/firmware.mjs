// Files as tools/firmware/firmware.py of HyphenOS makes them, and what a board reads back.
import { createHash, generateKeyPairSync, sign } from "node:crypto";

export const sha = (data) => createHash("sha256").update(data).digest("hex");
export const makeKey = () =>
  generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

export const PLACES = { "bootloader.bin": 0x1000, "partitions.bin": 0x8000, "boot_app0.bin": 0xe000, "firmware.bin": 0x10000 };
export const pack = ({ key, version = "0.2.0", board = "t-pcie-sim7600", files = {}, line = (text) => text, parts = (text) => text } = {}) => {
  const all = { "bootloader.bin": "boot", "partitions.bin": "table", "firmware.bin": "the firmware", ...files };
  const list = parts(
    Object.entries(PLACES)
      .filter(([n]) => n in all)
      .map(([n, at]) => `${at} ${all[n].length} ${sha(all[n])} ${n}\n`)
      .join(""),
  );
  const app = all["firmware.bin"];
  const signed = line(`hyphen-firmware-1 hyphen-os ${version} ${board} ${app.length} ${sha(app)} ${sha(list)}`);
  return {
    signed,
    signature: sign("sha256", Buffer.from(signed), key.privateKey).toString("base64"),
    parts: list,
    files: Object.fromEntries(Object.entries(all).map(([n, d]) => [n, Buffer.from(d).toString("base64")])),
  };
};

const row = (type, kind, at, size) => {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt16LE(0x50aa, 0);
  bytes.set([type, kind], 2);
  bytes.writeUInt32LE(at, 4);
  bytes.writeUInt32LE(size, 8);
  return bytes;
};
/** A partition table with its file area there. */
export const table = (at, size) =>
  Buffer.concat([row(1, 2, 0x9000, 0x5000), row(0, 0x10, 0x10000, 0x3c0000), row(1, 0x82, at, size), Buffer.alloc(64, 0xff)]);

/** The values in a board's own part. */
export const readOwn = (area) => {
  const values = {};
  const end = 20 + area.readUInt32LE(12);
  for (let at = 20; at < end; ) {
    const stop = area.indexOf(0, at);
    const size = area.readUInt32LE(stop + 1);
    values[area.toString("utf8", at, stop)] = area.toString("utf8", stop + 5, stop + 5 + size);
    at = stop + 6 + size;
  }
  return values;
};
