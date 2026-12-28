import { BadRequestError, HttpError, In } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import { DeviceProfile, DeviceSensor, Highlight, Sensor, Site } from "../models";
import {
  HIGHLIGHT_DISPLAYS,
  type HighlightSource,
  type SettingOverrides,
} from "../models/types";

/** The checks on what people set up. A refusal says what to change. */
export const refuse = (reason: string): never => {
  throw new BadRequestError(reason);
};
export const conflict = (reason: string): never => {
  throw new HttpError(409, reason);
};

const ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const isId = (value: unknown): value is string =>
  typeof value === "string" && ID.test(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown, what: string, longest = 100) => {
  if (typeof value !== "string" || !value.trim()) refuse(`${what} is missing`);
  const tidy = (value as string).trim();
  if (tidy.length > longest) refuse(`${what} is too long, ${longest} characters at most`);
  return tidy;
};
const optionalText = (value: unknown, what: string, longest?: number) =>
  value === undefined || value === null || value === ""
    ? undefined
    : text(value, what, longest);
const number = (value: unknown, what: string) =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : refuse(`${what} must be a number`);
const scale = (value: unknown) =>
  number(value, "The conversion") || refuse("Multiplying by 0 hides every value");
const onlyKnown = (value: Record<string, unknown>, known: string[], what: string) => {
  const other = Object.keys(value).find((key) => !known.includes(key));
  if (other) refuse(`${what} has no "${other}"`);
};
/** Without the fields that have nothing in them. */
const filled = <T extends object>(value: T) =>
  Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T;

// ---------- sites
const isTimeZone = (value: unknown) => {
  try {
    return !!value && !!new Intl.DateTimeFormat("en", { timeZone: value as string });
  } catch {
    return false;
  }
};

export const checkSite = (values: Partial<Site>, whole: boolean) => {
  const tidy = { ...values };
  if (whole || "name" in values) tidy.name = text(values.name, "The name");
  if (whole || "timezone" in values) {
    if (typeof values.timezone !== "string" || !isTimeZone(values.timezone)) {
      refuse('The time zone must be a name such as "America/Bogota"');
    }
  }
  if ("notes" in values) tidy.notes = optionalText(values.notes, "The notes", 5000) ?? null;
  return tidy;
};

/** For everything that saves devices. */
export const checkDeviceSite = async (values?: object) => {
  for (const { site } of [values ?? {}].flat() as { site?: unknown }[]) {
    if (site === undefined || site === null) continue;
    if (!isId(site) || !(await Site.existsBy({ id: site as UUID }))) {
      refuse("There is no such site");
    }
  }
};

// ---------- highlights
const SOURCE = ["profile", "sensor", "key", "label", "scale", "offset", "ask", "noReading"];

const checkSource = (source: unknown): HighlightSource => {
  if (!isObject(source)) return refuse("A source must say where the value comes from");
  onlyKnown(source, SOURCE, "A source");
  const { profile, sensor, noReading } = source;
  if ((profile === undefined) === (sensor === undefined)) {
    refuse("A source is one device profile or one sensor");
  }
  if (!isId(profile ?? sensor)) refuse("There is no such device profile or sensor");
  const none = noReading as (number | string)[] | undefined;
  if (
    none !== undefined &&
    (!Array.isArray(none) ||
      none.length > 10 ||
      !none.every((v) => (typeof v === "string" ? v.length <= 40 : Number.isFinite(v))))
  ) {
    refuse('"No reading" is a list of at most 10 numbers or words');
  }
  return filled({
    profile: profile as string | undefined,
    sensor: sensor as string | undefined,
    key: text(source.key, "The parameter", 200),
    label: optionalText(source.label, "The label"),
    scale: source.scale === undefined ? undefined : scale(source.scale),
    offset: source.offset === undefined ? undefined : number(source.offset, "The offset"),
    ask: optionalText(source.ask, "The question", 200),
    noReading: none,
  });
};

const checkSources = async (value: unknown) => {
  if (!Array.isArray(value) || value.length > 200) return refuse("The sources must be a list");
  const sources = value.map(checkSource);
  const places = sources.map((s) => `${s.profile ?? s.sensor} ${s.key}`);
  if (new Set(places).size !== places.length) refuse("The same source is in the list twice");
  for (const [model, name, ids] of [
    [DeviceProfile, "device profile", sources.map((s) => s.profile)],
    [Sensor, "sensor", sources.map((s) => s.sensor)],
  ] as const) {
    const wanted = [...new Set(ids.filter(isId))];
    if (!wanted.length) continue;
    const found = await (model as typeof Sensor).countBy({ id: In(wanted) });
    if (found !== wanted.length) refuse(`There is no such ${name}`);
  }
  return sources;
};

/** `ids` are the records it changes, or nothing for a new one. */
export const checkHighlight = async (values: Partial<Highlight>, ids?: string[]) => {
  const tidy = { ...values };
  if (!ids || "name" in values) {
    tidy.name = text(values.name, "The name");
    const same = await Highlight.createQueryBuilder("h")
      .where("lower(h.name) = lower(:name)", { name: tidy.name })
      .getMany();
    if (ids && ids.length > 1) refuse("Two highlights can't have the same name");
    if (same.some(({ id }) => !ids?.includes(id as string))) {
      conflict(`There is a highlight called ${tidy.name} already. Add a source to that one.`);
    }
  }
  if ("unit" in values) {
    if (typeof values.unit !== "string" || values.unit.length > 20) {
      refuse("The unit must be a short text, such as °C");
    }
    tidy.unit = values.unit!.trim();
  }
  if ("decimals" in values) {
    if (!Number.isInteger(values.decimals) || values.decimals! < 0 || values.decimals! > 10) {
      refuse("The decimals must be a whole number from 0 to 10");
    }
  }
  if ("show" in values && !HIGHLIGHT_DISPLAYS.includes(values.show!)) {
    refuse("Show it as a line, a bar or a number");
  }
  if ("position" in values && !Number.isInteger(values.position)) {
    refuse("The place in the list must be a whole number");
  }
  if ("sources" in values) tidy.sources = await checkSources(values.sources);
  if (!ids && tidy.position === undefined) {
    tidy.position = ((await Highlight.maximum("position", {})) ?? -1) + 1;
  }
  return tidy;
};

const usedBy = (from: "profile" | "sensor", id: string) =>
  Highlight.createQueryBuilder("h")
    .where("h.sources @> :source::jsonb", { source: JSON.stringify([{ [from]: id }]) })
    .getMany();

/** After a profile or a sensor is deleted. */
export const forgetSource = async (from: "profile" | "sensor", ids: string[]) => {
  for (const id of ids) {
    for (const highlight of await usedBy(from, id)) {
      highlight.sources = highlight.sources.filter((source) => source[from] !== id);
      await highlight.save();
    }
  }
};

// ---------- the settings of one sensor on one device
const OVERRIDE = ["show", "label", "scale", "offset"];

export const checkOverrides = async (
  value: unknown,
  from: "profile" | "sensor",
  id: string,
): Promise<SettingOverrides> => {
  if (!isObject(value)) return refuse("The settings must be a list by parameter");
  const known = (await usedBy(from, id))
    .flatMap((highlight) => highlight.sources)
    .filter((source) => source[from] === id)
    .map((source) => source.key);
  const tidy: SettingOverrides = {};
  for (const [key, change] of Object.entries(value)) {
    if (!known.includes(key)) refuse(`No highlight comes from "${key}" here`);
    if (!isObject(change)) return refuse("The settings must be a list by parameter");
    onlyKnown(change, OVERRIDE, "A setting");
    const show = change.show as SettingOverrides[string]["show"];
    if (show !== undefined && show !== "hidden" && !HIGHLIGHT_DISPLAYS.includes(show)) {
      refuse("Show it as a line, a bar or a number, or hide it");
    }
    const one = filled({
      show,
      label: optionalText(change.label, "The label"),
      scale: change.scale === undefined ? undefined : scale(change.scale),
      offset: change.offset === undefined ? undefined : number(change.offset, "The offset"),
    });
    if (Object.keys(one).length) tidy[key] = one;
  }
  return tidy;
};

export const checkNickname = (value: unknown) =>
  optionalText(value, "The name on this device") ?? null;

/** A sensor that a device has keeps its place in the library. */
export const checkSensorsUnused = async (ids: string[]) => {
  if (await DeviceSensor.onDevices().andWhere({ sensor: In(ids) }).getCount()) {
    conflict("This sensor is on a device. Take it off the device first.");
  }
};
