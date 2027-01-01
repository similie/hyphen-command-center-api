import { createPublicKey } from "node:crypto";
import { FirmwareProblem } from "./package";

/**
 * Who may sign the finished HyphenOS, the same list as in
 * include/system/firmware-keys.h there. Both are public. The second is a spare
 * one that is kept offline.
 */
const HYPHEN_OS = [
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEy7LYyA1MEh7X1FOZCndr9JRtcMl09OrPg4mYTDzeUfYnE6ZSwizCzaJsGRCtwxKL9QaPw2ZHIKUqjv93Rh2NRg==",
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEA/gNwNh+Ly9tRAMccNEtPE02T02zpBskWaoOuaLHKWDNkpFVZ6rldEPhLlivbahcv1n/EXZqjYY3tqC8loHzCg==",
];

/** Whoever builds HyphenOS with other keys names them in FIRMWARE_KEYS, separated by commas. */
export const trustedKeys = () => {
  const own = (process.env.FIRMWARE_KEYS ?? "").split(",").map((key) => key.replace(/\s|-----[A-Z ]+-----/g, ""));
  const keys = own.some(Boolean) ? own.filter(Boolean) : HYPHEN_OS;
  return keys.map((key) => {
    try {
      const made = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
      return made.export({ type: "spki", format: "pem" }).toString();
    } catch {
      throw new FirmwareProblem("FIRMWARE_KEYS of this server has something in it that is no public key");
    }
  });
};
