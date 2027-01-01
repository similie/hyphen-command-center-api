import type { Highlight } from "../../models";
import { FROM_PROFILE } from "../../models/device-sensor-setting";
import type { HighlightSource, SettingOverrides } from "../../models/types";
import { isObject } from "../objects";

/**
 * What a highlight is in one message: the same value that Hyphen shows for it,
 * whichever name the device has for it. Command Center does this in
 * `src/lib/highlights.ts`, and both have to agree.
 */
export type Meaning = {
  parameter: string;
  value: number | null;
  /** What to call it: "Soil moisture, 40 cm deep" when a device has several. */
  name: string;
  /** The sensor and its parameter, whichever name the message has for it. */
  from: string;
};
export type KnownDevice = {
  profile?: string | null;
  sensors: { key: string; sensor: string }[];
  settings: { key: string; nickname?: string | null; overrides: SettingOverrides }[];
};

const collect = (value: unknown, path: string, into: Map<string, unknown>) => {
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) collect(item, path ? `${path}.${key}` : key, into);
  } else if (path && !into.has(path)) into.set(path, value);
};
/** Readings go by their own name when they are in "payload", "payload-1" and so on. */
export const valuesIn = (content: unknown) => {
  const values = new Map<string, unknown>();
  if (!isObject(content)) return values;
  const groups = Object.keys(content).filter(
    (key) => /^payload(-\d+)?$/.test(key) && isObject(content[key]),
  );
  for (const key of groups) collect(content[key], "", values);
  if (!groups.length) collect(content, "", values);
  return values;
};

export const asNumber = (raw: unknown) =>
  typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
const readNumber = (raw: unknown, { noReading = [] }: HighlightSource) => {
  const value = asNumber(raw);
  const silent = noReading.some((none) => (typeof none === "number" ? none === value : none === raw));
  return silent || !Number.isFinite(value) ? null : value;
};

/** "vwc_1" for "soil_moisture:1", "dist_0" for a sensor that only has a pin. */
export const namesFor = (key: string, sensorKey: string, siblings: string[]) => {
  const number = sensorKey.split(":")[1];
  const zeroIsTaken = siblings.some((other) => other !== sensorKey && other.split(":")[1] === "0");
  return [...(number ? [`${key}_${number}`] : []), ...(zeroIsTaken ? [] : [`${key}_0`]), key];
};

/** "Soil moisture, 40 cm deep" when a device has several. */
export const nameOf = (
  highlight: Pick<Highlight, "name">,
  source: HighlightSource,
  own: { label?: string },
  setting: { nickname?: string | null } | undefined,
  sensorKey: string,
  several: boolean,
) => {
  const which = setting?.nickname ?? (several ? sensorKey.split(":").slice(1).join(":") : "");
  const name = own.label ?? source.label ?? highlight.name;
  return which ? `${name}, ${which}` : name;
};

/** Empty when the message doesn't have it. Several when the device has several sensors for it. */
export const meaningOf = (
  highlight: Pick<Highlight, "name" | "sources">,
  { profile, sensors, settings }: KnownDevice,
  content: unknown,
): Meaning[] => {
  const values = valuesIn(content);
  const places: { source: HighlightSource; key: string; parameter: string; several?: boolean }[] = [];
  for (const source of highlight.sources) {
    const keys = sensors.filter(({ sensor }) => sensor === source.sensor).map(({ key }) => key);
    for (const key of keys) {
      const parameter = namesFor(source.key, key, keys).find((name) => values.has(name));
      if (parameter) places.push({ source, key, parameter, several: keys.length > 1 });
    }
  }
  for (const source of highlight.sources) {
    if (!source.profile || source.profile !== profile || !values.has(source.key)) continue;
    places.push({ source, key: FROM_PROFILE, parameter: source.key });
  }
  const seen = new Set<string>();
  return places.flatMap(({ source, key, parameter, several }) => {
    const setting = settings.find((one) => one.key === key);
    const own = setting?.overrides[source.key] ?? {};
    // The sensor knows more about a value than the profile does, so it comes first.
    if (seen.has(parameter) || own.show === "hidden") return [];
    seen.add(parameter);
    const number = readNumber(values.get(parameter), source);
    const value =
      number === null
        ? null
        : number * (own.scale ?? source.scale ?? 1) + (own.offset ?? source.offset ?? 0);
    return [{ parameter, value, name: nameOf(highlight, source, own, setting, key, !!several), from: `${key} ${source.key}` }];
  });
};
