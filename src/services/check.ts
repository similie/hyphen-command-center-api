import { BadRequestError, HttpError, In, IsNull } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import {
  CommandDescription,
  Device,
  DeviceProfile,
  DeviceSensor,
  Forwarder,
  Highlight,
  Sensor,
  Site,
} from "../models";
import {
  HIGHLIGHT_DISPLAYS,
  DeviceConfigActionType,
  FOR_AGENTS,
  INPUT_KINDS,
  OVER_TIME,
  ParameterValueOwnerBy,
  type CommandInput,
  type HighlightSource,
  type ProblemKind,
  type ProblemLimits,
  type SettingOverrides,
} from "../models/types";
import { CertificateManager } from "./certificate-manager";
import { reachesDevices } from "./commands";
import { isObject } from "./objects";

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

export { isObject };

export const text = (value: unknown, what: string, longest = 100) => {
  if (typeof value !== "string" || !value.trim()) refuse(`${what} is missing`);
  const tidy = (value as string).trim();
  if (tidy.length > longest) refuse(`${what} is too long, ${longest} characters at most`);
  return tidy;
};
export const optionalText = (value: unknown, what: string, longest?: number) =>
  value === undefined || value === null || value === ""
    ? undefined
    : text(value, what, longest);
export const number = (value: unknown, what: string) =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : refuse(`${what} must be a number`);
const scale = (value: unknown) =>
  number(value, "The conversion") || refuse("Multiplying by 0 hides every value");
export const onlyKnown = (value: Record<string, unknown>, known: string[], what: string) => {
  const other = Object.keys(value).find((key) => !known.includes(key));
  if (other) refuse(`${what} has no "${other}"`);
};
/** Without the fields that have nothing in them. */
export const filled = <T extends object>(value: T) =>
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

/** From the deepest sea to above the highest mountain. */
export const isElevation = (value: unknown): value is number =>
  typeof value === "number" && value >= -12_000 && value <= 10_000;

/** For everything that saves devices. */
export const checkDevice = async (values?: object) => {
  for (const { site, elevation } of [values ?? {}].flat() as { site?: unknown; elevation?: unknown }[]) {
    if (elevation !== undefined && elevation !== null && !isElevation(elevation)) {
      refuse("The elevation must be a number of metres between -12000 and 10000");
    }
    if (site === undefined || site === null) continue;
    if (!isId(site) || !(await Site.existsBy({ id: site as UUID }))) {
      refuse("There is no such site");
    }
  }
};

// ---------- device profiles
export const checkProfile = (values: Partial<DeviceProfile>) => {
  const count = (value: unknown, what: string) => {
    if (!Number.isInteger(value) || (value as number) < 1) refuse(`${what} must be 1 or more`);
  };
  if (values.offline !== undefined) count(values.offline, "The minutes until a device is offline");
  if (values.sensorLimit !== undefined && values.sensorLimit !== null) {
    count(values.sensorLimit, "The most sensors on a device");
  }
  const firmware = values.firmware === undefined ? {} : { firmware: values.firmware || null };
  if (firmware.firmware && !isBoard(firmware.firmware)) refuse("This can't be a kind of board");
  const problems = values.problems === undefined ? {} : { problems: checkLimits(values.problems) };
  return { ...values, ...firmware, ...problems };
};
const isBoard = (value: unknown) => typeof value === "string" && /^[\w.+-]{1,31}$/.test(value);

const LIMITS: Record<ProblemKind, string[]> = {
  offline: ["on"],
  battery: ["on", "below", "until", "key", "unit"],
  no_reading: ["on", "times"],
  signal: ["on", "below", "minutes", "key", "unit"],
  rolled_back: ["on"],
};
const between = (value: unknown, most: number, what: string) => {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > most) {
    refuse(`${what} must be from 1 to ${most}`);
  }
};
/** What a profile calls a problem. */
const checkLimits = (value: unknown): ProblemLimits => {
  if (!isObject(value)) return refuse("The problems must say what differs from the normal limits");
  onlyKnown(value, Object.keys(LIMITS), "The list of problems");
  const tidy = Object.entries(value).map(([kind, limits]) => {
    if (!isObject(limits)) return refuse("The limits of a problem are missing");
    onlyKnown(limits, LIMITS[kind as ProblemKind], "This problem");
    const { on, below, until, times, minutes, key, unit } = limits;
    if (on !== undefined && typeof on !== "boolean") refuse("A problem is on or off");
    if (below !== undefined) number(below, "The limit");
    if (until !== undefined && number(until, "The end") < ((below as number) ?? 30)) {
      refuse("A battery that recovers is above the limit");
    }
    if (times !== undefined) between(times, 100, "The number of empty readings");
    if (minutes !== undefined) between(minutes, 7 * 24 * 60, "The minutes of weak signal");
    return [
      kind,
      filled({
        ...limits,
        ...(key !== undefined && { key: text(key, "The parameter", 200) }),
        ...(unit !== undefined && { unit: optionalText(unit, "The unit", 10) }),
      }),
    ];
  });
  return Object.fromEntries(tidy);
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
  if ("overTime" in values && !OVER_TIME.includes(values.overTime!)) {
    refuse("Over a longer time it is an average or a total");
  }
  if (!ids && tidy.overTime === undefined) tidy.overTime = tidy.show === "bar" ? "total" : "average";
  if ("onMap" in values && typeof values.onMap !== "boolean") {
    refuse("It is offered on the map or it isn't");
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

// ---------- what a function or variable means
const INPUT = ["kind", "min", "max", "whole", "unit", "choices", "hint", "secret"];
const yesOrNo = (value: unknown, what: string) =>
  value === undefined || typeof value === "boolean" ? (value as boolean | undefined) : refuse(`${what} is yes or no`);
/** Answers come as numbers or words, and are compared as text. */
const answerText = (value: unknown, what: string) =>
  text(typeof value === "number" ? String(value) : value, what);
const list = (value: unknown, what: string) =>
  Array.isArray(value) && value.length <= 50 ? value : refuse(`${what} must be a short list`);
const once = (values: string[], what: string) => {
  if (new Set(values).size !== values.length) refuse(`${what} is in the list twice`);
};

const checkInput = (value: unknown): CommandInput => {
  if (!isObject(value)) return refuse("The value must say what to type");
  onlyKnown(value, INPUT, "A value");
  const kind = value.kind as CommandInput["kind"];
  if (!INPUT_KINDS.includes(kind)) refuse(`A value is one of these: ${INPUT_KINDS.join(", ")}`);
  const bound = (what: "min" | "max") =>
    value[what] === undefined ? undefined : number(value[what], "The limit");
  const [min, max] = [bound("min"), bound("max")];
  if (min !== undefined && max !== undefined && min > max) {
    refuse("The lowest value is higher than the highest");
  }
  const choices =
    kind === "choice"
      ? list(value.choices, "The choices").map((choice) => ({
          value: answerText(choice?.value, "The value of a choice"),
          label: text(choice?.label, "The name of a choice"),
        }))
      : undefined;
  if (choices && !choices.length) refuse("Add at least one choice");
  once(choices?.map((choice) => choice.value) ?? [], "A choice");
  return filled({
    kind,
    ...(kind === "number" && { min, max, whole: yesOrNo(value.whole, "Whole numbers only") }),
    unit: optionalText(value.unit, "The unit", 40),
    choices,
    hint: optionalText(value.hint, "The example", 200),
    secret: yesOrNo(value.secret, "Hiding the value"),
  });
};

const checkRefusals = (value: unknown) => {
  const refusals = list(value, "The answers").map((refusal) => {
    if (!isObject(refusal)) return refuse("An answer needs the value that the device sends");
    onlyKnown(refusal, ["answer", "reason"], "An answer");
    return filled({
      answer: answerText(refusal.answer, "The answer"),
      reason: optionalText(refusal.reason, "The reason", 300),
    });
  });
  once(refusals.map((refusal) => refusal.answer), "An answer");
  return refusals;
};

export const checkCommandDescription = async (
  values: Partial<CommandDescription>,
  ids?: string[],
) => {
  const tidy = { ...values };
  const current = ids?.length === 1 ? await CommandDescription.findOneBy({ id: ids[0] as UUID }) : null;
  if (!ids || "type" in values) {
    if (!Object.values<string>(DeviceConfigActionType).includes(values.type as string)) {
      refuse("It is a Function or a Variable");
    }
  }
  if (!ids || "name" in values) {
    tidy.name = text(values.name, "The name");
    if (!/^[^/+#$*\s\0]+\*?$/.test(tidy.name)) {
      refuse("The name must be as the device registers it. It may end with * for every name that starts so.");
    }
  }
  if ("profile" in values) {
    tidy.profile = values.profile || null;
    if (tidy.profile && (!isId(tidy.profile) || !(await DeviceProfile.existsBy({ id: tidy.profile as UUID })))) {
      refuse("There is no such device profile");
    }
  }
  if (!ids || "input" in values) tidy.input = checkInput(values.input ?? { kind: "text" });
  if (!ids || "refusals" in values) tidy.refusals = checkRefusals(values.refusals ?? []);
  if ("description" in values) tidy.description = optionalText(values.description, "The description", 500) ?? null;
  if ("confirm" in values) tidy.confirm = optionalText(values.confirm, "The warning", 500) ?? null;
  yesOrNo(values.repeat, "Safe to repeat");
  yesOrNo(values.listed, "Shown under Controls");
  if ("agents" in values && !FOR_AGENTS.includes(values.agents!)) {
    refuse(`What agents may do is one of these: ${FOR_AGENTS.join(", ")}`);
  }

  const whole = { ...current, ...tidy };
  if (whole.repeat && whole.confirm) {
    refuse("Something that needs a warning isn't safe to repeat");
  }
  if (!ids || "name" in values || "type" in values || "profile" in values) {
    if (ids && ids.length > 1) refuse("Change these one at a time");
    const same = await CommandDescription.findBy({
      type: whole.type,
      name: whole.name,
      profile: whole.profile ?? IsNull(),
    });
    if (same.some(({ id }) => !ids?.includes(id as string))) {
      conflict(`${whole.name} is described already. Change that one.`);
    }
  }
  return tidy;
};

// ---------- forwarders
/** What a forwarder can run on. The system stands for every device. */
const RUNS_ON = () =>
  ({
    [ParameterValueOwnerBy.DEVICE]: [Device as unknown as typeof Site, "device"],
    [ParameterValueOwnerBy.SITE]: [Site, "site"],
    [ParameterValueOwnerBy.SENSOR]: [Sensor as unknown as typeof Site, "sensor"],
  }) as Partial<Record<ParameterValueOwnerBy, [typeof Site, string]>>;

/** The part we can see now. What a message fills in is checked when it is sent. */
export const checkTargets = (targets: unknown) => {
  for (const target of Array.isArray(targets) ? targets : []) {
    const topic = target?.topicTemplate;
    if (typeof topic === "string" && (/[+#\0]/.test(topic) || reachesDevices(topic))) {
      refuse("A forwarder can't send to a topic that devices listen to, or to one with + or #");
    }
  }
};

export const checkForwarder = async (values: Partial<Forwarder>, changes = false) => {
  const tidy = { ...values };
  checkTargets(tidy.targets);
  if (changes && !("ownedBy" in tidy) && !("owner" in tidy)) return tidy;
  if (changes && tidy.ownedBy === undefined) refuse("Say what this forwarder runs on");
  const { ownedBy = ParameterValueOwnerBy.SYSTEM, owner } = tidy;
  if (ownedBy === ParameterValueOwnerBy.SYSTEM) {
    return { ...tidy, ownedBy, owner: owner || (CertificateManager.instance.id as UUID) };
  }
  const [model, name] =
    RUNS_ON()[ownedBy] ??
    refuse("A forwarder runs on every device, a site, a sensor or one device");
  if (!isId(owner) || !(await model.existsBy({ id: owner as UUID }))) {
    refuse(`There is no such ${name}`);
  }
  return tidy;
};

export const checkNoForwarders = async (
  ownedBy: ParameterValueOwnerBy.SITE | ParameterValueOwnerBy.SENSOR,
  ids: string[],
) => {
  const [first] = await Forwarder.findBy({ ownedBy, owner: In(ids) });
  if (first) conflict(`The forwarder "${first.name}" runs on this ${ownedBy}. Change it first.`);
};

/** A sensor that a device has keeps its place in the library. */
export const checkSensorsUnused = async (ids: string[]) => {
  await checkNoForwarders(ParameterValueOwnerBy.SENSOR, ids);
  if (await DeviceSensor.onDevices().andWhere({ sensor: In(ids) }).getCount()) {
    conflict("This sensor is on a device. Take it off the device first.");
  }
};
