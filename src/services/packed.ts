/**
 * Devices may send MessagePack instead of JSON, because it is smaller. It is
 * turned into JSON as soon as it arrives, so nothing after this has to know.
 *
 * It reads what JSON has too: objects, lists, text, numbers, true, false and
 * null. Lengths are checked before they are believed, because any device can
 * send anything.
 */
const DEEPEST = 32;

/**
 * Short numbers travel in 32 bits, and ArduinoJson puts them up to 2.3 steps
 * beside the right place: 0.776 arrives as 0.7759999632835388. Six digits always
 * fit in 32 bits, so they are taken when they lie within that distance.
 */
const shortNumber = (sent: number) => {
  const six = Number(sent.toPrecision(6));
  const step = 2 ** (Math.floor(Math.log2(Math.abs(sent))) - 23);
  return Math.abs(six - sent) <= 2.5 * step ? six : Number(sent.toPrecision(7));
};

const read = (bytes: Buffer): unknown => {
  let at = 0;
  const take = (size: number) => {
    if (size > bytes.length - at) throw new Error("it ends too early");
    at += size;
    return at - size;
  };
  const text = (size: number) => {
    const from = take(size);
    return bytes.toString("utf8", from, from + size);
  };
  const list = (size: number, depth: number) => {
    // Everything takes a byte at least.
    if (size > bytes.length - at) throw new Error("it ends too early");
    return Array.from({ length: size }, () => value(depth + 1));
  };
  const object = (size: number, depth: number) => {
    if (size * 2 > bytes.length - at) throw new Error("it ends too early");
    return Object.fromEntries(
      Array.from({ length: size }, () => {
        const name = value(depth + 1);
        if (typeof name !== "string") throw new Error("a name isn't text");
        return [name, value(depth + 1)];
      }),
    );
  };
  const value = (depth: number): unknown => {
    if (depth > DEEPEST) throw new Error("it is too deep");
    const type = bytes[take(1)]!;
    if (type <= 0x7f) return type;
    if (type <= 0x8f) return object(type & 0x0f, depth);
    if (type <= 0x9f) return list(type & 0x0f, depth);
    if (type <= 0xbf) return text(type & 0x1f);
    if (type >= 0xe0) return type - 0x100;
    switch (type) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xca:
        return shortNumber(bytes.readFloatBE(take(4)));
      case 0xcb:
        return Number(bytes.readDoubleBE(take(8)).toPrecision(15));
      case 0xcc:
        return bytes.readUInt8(take(1));
      case 0xcd:
        return bytes.readUInt16BE(take(2));
      case 0xce:
        return bytes.readUInt32BE(take(4));
      case 0xcf:
        return Number(bytes.readBigUInt64BE(take(8)));
      case 0xd0:
        return bytes.readInt8(take(1));
      case 0xd1:
        return bytes.readInt16BE(take(2));
      case 0xd2:
        return bytes.readInt32BE(take(4));
      case 0xd3:
        return Number(bytes.readBigInt64BE(take(8)));
      case 0xd9:
        return text(bytes.readUInt8(take(1)));
      case 0xda:
        return text(bytes.readUInt16BE(take(2)));
      case 0xdb:
        return text(bytes.readUInt32BE(take(4)));
      case 0xdc:
        return list(bytes.readUInt16BE(take(2)), depth);
      case 0xdd:
        return list(bytes.readUInt32BE(take(4)), depth);
      case 0xde:
        return object(bytes.readUInt16BE(take(2)), depth);
      case 0xdf:
        return object(bytes.readUInt32BE(take(4)), depth);
      default:
        throw new Error(`0x${type.toString(16)} has no place in JSON`);
    }
  };
  const all = value(0);
  if (at < bytes.length) throw new Error("something comes after its end");
  return all;
};

/** How an object or a list starts. JSON never does, and other text hardly ever. */
const looksPacked = ([first = 0]: Buffer) =>
  (first >= 0x80 && first <= 0x9f) || (first >= 0xdc && first <= 0xdf);

/** What a message says, as text. Packed messages become JSON. */
export const textOf = (message: Buffer) => {
  if (!looksPacked(message)) return message.toString();
  try {
    return JSON.stringify(read(message));
  } catch (error) {
    console.warn(`A packed message can't be read: ${(error as Error).message}`);
    return message.toString();
  }
};
