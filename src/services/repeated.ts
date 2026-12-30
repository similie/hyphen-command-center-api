import type { UUID } from "@similie/hyphen-command-server-types";
import { createHash } from "node:crypto";

/**
 * A device sends a reading again when nobody confirmed it, and the first one may
 * have arrived all the same. HyphenOS gives each reading an "__id", so both get
 * the same id here, and the second one is noticed. Nothing for a message without.
 */
export const idOfReading = (identity: string, message: string) => {
  let own: unknown;
  try {
    own = (JSON.parse(message) as { __id?: unknown } | null)?.__id;
  } catch {
    return undefined;
  }
  if (typeof own !== "string" || !own || own.length > 100) return undefined;
  const hex = createHash("sha256").update(`${identity}\n${own}`).digest("hex");
  // The shape of a UUID made from a name (version 5).
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-") as UUID;
};
