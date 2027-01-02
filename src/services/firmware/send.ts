import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ExpressResponse } from "@similie/ellipsies";

const CHUNK_SIZE = 64 * 1024; // 64 KB
const DELAY_MS = 25; // 25 ms pause between chunks (adjust as needed)

/** "bytes=1000-", from a board that has the first 1000 already. Anything else gets the whole file. */
const startIn = (range: string | undefined) => {
  const [, from] = /^bytes=(\d{1,10})-$/.exec(range ?? "") ?? [];
  return from === undefined ? undefined : Number(from);
};

const inPieces = async function* (data: Buffer) {
  for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
    yield data.subarray(offset, offset + CHUNK_SIZE);
    await new Promise((r) => setTimeout(r, DELAY_MS));
  }
};

/** Sends firmware to a board, in small pieces because a modem isn't fast. */
export const sendFirmware = async (res: ExpressResponse, data: Buffer, deviceId: string) => {
  const from = startIn(res.req.headers.range);
  if (from !== undefined && from >= data.length) {
    res.setHeader("Content-Range", `bytes */${data.length}`);
    res.status(416).json({ error: "The file ends before that" });
    return;
  }
  const rest = data.subarray(from ?? 0);
  if (from !== undefined) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${from}-${data.length - 1}/${data.length}`);
  }
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="firmware.bin"`);
  res.setHeader("Content-Length", rest.length.toString());
  res.setHeader("Connection", "close");
  const which = `${rest.length} bytes${from ? ` from ${from} on` : ""}`;
  console.log(`📦 Streaming OTA firmware for ${deviceId} (${which})...`);
  try {
    await pipeline(Readable.from(inPieces(rest), { objectMode: false }), res);
    console.log(`✅ Firmware stream complete for ${deviceId}`);
  } catch (error) {
    // The board asks for the rest when it is back.
    console.log(`The connection of ${deviceId} broke off during the download:`, (error as Error).message);
  }
};
