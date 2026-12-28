import { BadRequestError } from "@similie/ellipsies";

// Values from the firmware form end up in a compiler command. PlatformIO runs
// a line that starts with "!", and hands the rest to a shell. It puts quotes
// around a value only when there is a space in it.
const NEVER = /[\p{Cc}\u2028\u2029"\\`{}]|\$\(/u;
const ONLY_IN_QUOTES = /[;&|<>']/;

const refuse = (name: string, why: string): never => {
  throw new BadRequestError(`${name} ${why}`);
};

const checkText = (name: string, value: string) => {
  if (NEVER.test(value) || (ONLY_IN_QUOTES.test(value) && !value.includes(" "))) {
    refuse(name, "has a character that can't be used in firmware");
  }
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Checks what someone typed in the firmware form. Whoever may edit the script
 * chose the defaults, so those are left as they are.
 */
export const typedBuildValues = (
  typed: Record<string, unknown> = {},
  defaults: Record<string, unknown> = {},
  schema: Record<string, unknown> = {},
) => {
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(typed)) {
    if (same(value, defaults[name])) continue;
    if (value === null || value === undefined || value === "" || typeof value === "boolean") {
      values[name] = value;
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number") {
      refuse(name, "needs to be a text or a number");
    }
    const text = String(value);
    if (schema[name] === "number") {
      if (!/^-?\d+(\.\d+)?$/.test(text)) refuse(name, "needs to be a number");
      values[name] = value;
      continue;
    }
    // People may have typed "\ " or "\'", which used to be the only way.
    const plain = text.replace(/\\([ '])/g, "$1");
    checkText(name, plain);
    values[name] = plain.replace(/[ ']/g, "\\$&");
  }
  return values;
};

/** Checks the details of a device that the script puts in the firmware. */
export const checkDeviceInScript = (script: string, device: object) => {
  for (const [, path] of script.matchAll(/\{\s*device\.([\w.]+)\s*\}/g)) {
    const value = path
      .split(".")
      .reduce<any>((part, key) => part?.[key], device);
    if (value !== null && value !== undefined) {
      const text = typeof value === "object" ? JSON.stringify(value) : String(value);
      checkText(`device.${path}`, text.replace(/\\([ '])/g, "$1"));
    }
  }
};
