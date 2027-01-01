import { Writable } from "node:stream";
import type { ExpressResponse } from "@similie/ellipsies";

const CHUNK_SIZE = 64 * 1024; // 64 KB
const DELAY_MS = 25; // 25 ms pause between chunks (adjust as needed)

/** Sends firmware to a board, in small pieces because a modem isn't fast. */
export const sendFirmware = async (
  res: ExpressResponse,
  parts: AsyncIterable<Buffer> | Iterable<Buffer>,
  contentLength: number,
  deviceId: string,
) => {
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="firmware.bin"`);
  res.setHeader("Content-Length", contentLength.toString());
  res.setHeader("Connection", "close");
  console.log(`📦 Streaming OTA firmware for ${deviceId} (${contentLength} bytes)...`);

  // Create a writable stream wrapper for res so we can await drain
  const writable = new Writable({
    write(chunk, encoding, callback) {
      const ok = res.write(chunk, encoding);
      if (!ok) {
        res.once("drain", () => callback());
      } else {
        callback();
      }
    },
    final(callback) {
      res.end();
      callback();
    },
  });

  let totalWritten = 0;
  for await (const chunk of parts) {
    for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE) {
      const slice = chunk.subarray(offset, offset + CHUNK_SIZE);
      writable.write(slice);
      totalWritten += slice.length;
      if (totalWritten % (512 * 1024) === 0) {
        console.log(`… ${totalWritten}/${contentLength} bytes`);
      }
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }
  }
  await new Promise<void>((r, rej) => {
    writable.end(() => r());
    writable.on("error", rej);
  });
  console.log(`✅ Firmware stream complete for ${deviceId}`);
};
