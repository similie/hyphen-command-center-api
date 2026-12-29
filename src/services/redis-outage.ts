import { HttpError } from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";

/** A restart of Redis takes a moment. Nobody should look at a blank page for longer. */
const PATIENCE = 3000;

/**
 * Without somebody who listens, one broken connection to Redis stops the whole
 * service. With it, the client connects again by itself, and what it was asked
 * meanwhile waits for that.
 */
export const surviveOutages = () => {
  const { client } = RedisCache as unknown as {
    client: NodeJS.EventEmitter;
  };
  let away = false;
  client.on("error", (error: Error) => {
    if (!away) console.error("Redis is away, trying again:", error.message);
    away = true;
  });
  client.on("ready", () => {
    if (away) console.log("Redis is back");
    away = false;
  });
};

/** For an answer from Redis somebody waits for: rather an error than nothing at all. */
export const soon = async <T>(answer: Promise<T>): Promise<T> => {
  let late: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        late = setTimeout(() => reject(new Error("Redis takes too long")), PATIENCE);
      }),
    ]);
  } catch (error) {
    console.error("No answer from Redis:", error.message);
    throw new HttpError(503, "Hyphen is not ready. Try again in a moment.");
  } finally {
    clearTimeout(late);
  }
};
