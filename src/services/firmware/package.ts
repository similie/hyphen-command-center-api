import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * One finished firmware for every board of a kind, in the one file that
 * tools/firmware/firmware.py of HyphenOS makes for a release. A board checks the
 * same signature again, so a file that is refused here would be refused there.
 */
export type FirmwarePackage = {
  software: string;
  version: string;
  /** The kind of board. */
  board: string;
  /** Of the part that goes over the air. */
  size: number;
  sha256: string;
  /** What a board gets to see of it: the line that was signed, and the signature. */
  signed: string;
  signature: string;
  /** Which key signed it. */
  key: string;
  parts: FirmwarePart[];
};
export type FirmwarePart = { address: number; name: string; data: Buffer };

/** Says what is wrong with a file. */
export class FirmwareProblem extends Error {}
const refuse = (why: string): never => {
  throw new FirmwareProblem(why);
};

export const APP = "firmware.bin";
// A board keeps them in places of this size.
const LINE =
  /^hyphen-firmware-1 ([\w.+-]{1,23}) ([\w.+-]{1,23}) ([\w.+-]{1,31}) (\d{1,8}) ([\da-f]{64}) ([\da-f]{64})$/;
const PART = /^(\d{1,8}) (\d{1,8}) ([\da-f]{64}) ([\w.-]{1,64})$/;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** A short name for a public key, the same wherever it is written down. */
export const keyName = (pem: string) =>
  sha256(createPublicKey(pem).export({ type: "spki", format: "der" })).slice(0, 16);

const text = (value: unknown, what: string) =>
  typeof value === "string" ? value : refuse(`This is no firmware file: it has no ${what}`);

export const readPackage = (raw: Buffer | string, keys: string[]): FirmwarePackage => {
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(raw.toString());
  } catch {
    return refuse("This is no firmware file");
  }
  const signed = text(file?.signed, "signed line");
  const signature = text(file.signature, "signature");
  const signer = keys.find((pem) =>
    verify("sha256", Buffer.from(signed), pem, Buffer.from(signature, "base64")),
  );
  // Nothing in the file counts before this.
  if (!signer) return refuse("It isn't signed with a key that this Hyphen trusts");

  const line = LINE.exec(signed) ?? refuse("It is signed, but for something else");
  const [, software, version, board, size, sum, listSum] = line;
  const list = text(file.parts, "list of parts");
  if (sha256(list) !== listSum) refuse("The list of its parts was changed");
  const files = Object(file.files) as Record<string, unknown>;
  const parts = list
    .trimEnd()
    .split("\n")
    .map((row) => {
      const [, address, length, partSum, name] = PART.exec(row) ?? refuse("The list of its parts makes no sense");
      const data = Buffer.from(text(Object.hasOwn(files, name) ? files[name] : undefined, name), "base64");
      if (data.length !== Number(length) || sha256(data) !== partSum) refuse(`${name} was changed`);
      return { address: Number(address), name, data };
    });
  const app = parts.find(({ name }) => name === APP);
  if (!app || app.data.length !== Number(size) || sha256(app.data) !== sum) {
    return refuse(`${APP} isn't the signed one`);
  }
  return {
    software,
    version,
    board,
    size: Number(size),
    sha256: sum,
    signed,
    signature,
    key: keyName(signer),
    parts,
  };
};

const numbers = (version: string) => {
  const [main, ...rest] = version.split("+")[0].split("-");
  return { main: main.split(".").map((part) => Number(part) || 0), rest: rest.join("-") };
};
/** The newest first. 0.2.0-rc1 comes before 0.2.0. */
export const byVersion = (a: string, b: string) => {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(x.main.length, y.main.length); i++) {
    const difference = (y.main[i] ?? 0) - (x.main[i] ?? 0);
    if (difference) return difference;
  }
  if (x.rest === y.rest) return 0;
  if (!x.rest || !y.rest) return x.rest ? 1 : -1;
  return y.rest.localeCompare(x.rest, "en", { numeric: true });
};
