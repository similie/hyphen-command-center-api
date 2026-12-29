import { isObject } from "../objects";
import { Stop } from "./problem";

/**
 * Places in a message, such as `payload.t`, `list[0]` or `air["Soil temp"]`,
 * and texts that use them: `Level at {{ device.name }}`.
 */

const PART = /^(?:\.?([^.[\]"'{}\s]+)|\[(\d+)\]|\["((?:[^"\\]|\\.)+)"\])/;
/** These would change how objects work, not what is in this one. */
const NEVER = ["__proto__", "prototype", "constructor"];

export const parsePath = (text: unknown): string[] | undefined => {
  if (typeof text !== "string" || !text || text.length > 500 || text.startsWith(".")) return undefined;
  const parts: string[] = [];
  let rest = text;
  while (rest) {
    const found = PART.exec(rest);
    // The first part has no dot in front of it, and every next one needs it.
    if (!found || (found[1] && parts.length && !rest.startsWith("."))) return undefined;
    parts.push(found[1] ?? found[2] ?? found[3].replace(/\\(.)/g, "$1"));
    rest = rest.slice(found[0].length);
  }
  return parts.some((part) => NEVER.includes(part)) ? undefined : parts;
};
const pathOf = (text: string) => {
  const path = parsePath(text);
  if (!path) throw new Stop("no_path", { reference: text });
  return path;
};

export const read = (value: unknown, path: string[]): unknown => {
  for (const part of path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
};

/** Gives back a changed copy, because other wires still use this one. */
const change = (
  value: unknown,
  [part, ...rest]: string[],
  to: (current: unknown) => unknown,
  field: string,
): unknown => {
  if (part === undefined) return to(value);
  const list = Array.isArray(value) && /^\d{1,4}$/.test(part);
  if (!list && value !== undefined && value !== null && !isObject(value)) {
    throw new Stop("not_object", { field });
  }
  if (list) {
    const copy = [...(value as unknown[])];
    copy[Number(part)] = change(copy[Number(part)], rest, to, field);
    return copy;
  }
  const current = (value ?? {}) as Record<string, unknown>;
  const next = change(Object.hasOwn(current, part) ? current[part] : undefined, rest, to, field);
  return { ...current, [part]: next };
};
/** An empty field stands for the whole message. */
export const readField = (message: unknown, field: string) =>
  field ? read(message, pathOf(field)) : message;
export const writeField = (message: unknown, field: string, value: unknown) =>
  field ? change(message, pathOf(field), () => value, field) : value;
export const removeField = (message: unknown, field: string) => {
  const path = pathOf(field);
  const last = path.pop()!;
  const holder = read(message, path);
  if (!isObject(holder) || !Object.hasOwn(holder, last)) return message;
  const { [last]: _gone, ...rest } = holder;
  return change(message, path, () => rest, field);
};

// ---------- {{ references }}
export type Look = (path: string[]) => unknown;

/** Cuts a text at its references. */
const cut = (text: string) => {
  const parts: ({ text: string } | { reference: string })[] = [];
  let at = 0;
  for (;;) {
    const from = text.indexOf("{{", at);
    const to = from < 0 ? -1 : text.indexOf("}}", from);
    if (to < 0) break;
    if (from > at) parts.push({ text: text.slice(at, from) });
    parts.push({ reference: text.slice(from + 2, to).trim() });
    at = to + 2;
  }
  if (at < text.length || !parts.length) parts.push({ text: text.slice(at) });
  return parts;
};

/** Every reference in a setting, however deep. */
export const references = (value: unknown): string[] => {
  if (typeof value === "string") return cut(value).flatMap((part) => ("reference" in part ? [part.reference] : []));
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(references);
};

const asText = (value: unknown) =>
  value === undefined || value === null
    ? ""
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);

/** A reference on its own gives the value as it is, a number stays a number. */
export const fill = (value: unknown, look: Look): unknown => {
  if (typeof value === "string") {
    const parts = cut(value);
    if (parts.length === 1 && "reference" in parts[0]) return look(pathOf(parts[0].reference));
    return parts.map((part) => ("text" in part ? part.text : asText(look(pathOf(part.reference))))).join("");
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, look) ?? null);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const filled = fill(item, look);
      return filled === undefined ? [] : [[key, filled]];
    }),
  );
};

/** For an address or a topic, where a value that is missing means another place. */
export const fillAll = (text: string, look: Look, write: (value: string, reference: string) => string) =>
  cut(text)
    .map((part) => {
      if ("text" in part) return part.text;
      const { reference } = part;
      const value = asText(look(pathOf(reference)));
      if (!value) throw new Stop("no_value", { reference });
      return write(value, reference);
    })
    .join("");
