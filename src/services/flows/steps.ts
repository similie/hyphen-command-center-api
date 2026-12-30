import type { FlowStep, FlowStepKind, ServiceAction } from "../../models/types";
import { isObject } from "../objects";
import type { Meaning } from "./meaning";
import { type ProblemCode, Stop } from "./problem";
import { ALONE, passes, type Test, TESTS } from "./tests";
import { fill, fillAll, type Look, parsePath, readField, references, removeField, writeField } from "./values";

/** What goes along a wire. Steps make a new one, because other wires still use it. */
export type Item = { message: unknown; found: Record<string, unknown> };
/** Where it goes on. Without `out` it is the only way out of the step. */
export type Way = { out?: string; item: Item };
export type Settings = Record<string, any>;

/** What a step can say about its settings before anything runs. */
export type Checker = {
  say(code: ProblemCode, values?: Record<string, string | number>): void;
  warn(code: ProblemCode, values?: Record<string, string | number>): void;
  highlight(id: unknown): void;
  connection(settings: Settings, use: "send" | "ask"): void;
  code(text: string): Promise<void>;
};

export type Parked =
  | { kind: "wait"; seconds: number }
  | { kind: "pace"; seconds: number; line: "device" | "flow"; others: "wait" | "drop" }
  | { kind: "collect"; seconds: number; count?: number; line: "device" | "flow" }
  /** Another system didn't answer, so the step does it once more. */
  | { kind: "again"; seconds: number };

/** What a step can do while a message is there. */
export type Walk = {
  step: FlowStep;
  item: Item;
  look: Look;
  now: number;
  recall(name: string): Promise<unknown>;
  remember(name: string, value: unknown): void;
  meaning(highlight: string): Meaning[];
  code(text: string, item: Item): Promise<unknown>;
  ask(settings: Settings): Promise<{ answer: unknown } | { reason: string; again?: number }>;
  send(settings: Settings): void;
  park(how: Parked): void;
  warn(code: ProblemCode, values?: Record<string, string | number>): void;
  /** Writes something down for people who look. */
  log(value: unknown, found?: Item["found"]): void;
  leads(out: string): boolean;
};

export type StepKind = {
  /** The names of its ways out. "" is the usual one. */
  outs?: (settings: Settings) => string[];
  /** What the steps after it know as `found.name`. */
  gives?: (settings: Settings) => string[];
  /** What comes out isn't from one device any more, or not from one message. */
  forgets?: (settings: Settings) => ("device" | "received" | "found" | "highlight")[];
  check(settings: Settings, checker: Checker): void | Promise<void>;
  run(settings: Settings, walk: Walk): Way[] | Promise<Way[]>;
};

// ---------- small checks
export const MOST_ITEMS = 1000;
const DAY = 24 * 60 * 60;
const NAME = /^[A-Za-z_][\w-]{0,39}$/;

const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []) as Settings[];
const texts = (value: unknown) => (Array.isArray(value) ? value.filter((one) => typeof one === "string") : []) as string[];
const isEmpty = (value: unknown) => value === undefined || value === null || value === "";

const field = ({ say }: Checker, value: unknown, what: string, setting: string, needed = true) => {
  if (isEmpty(value)) return void (needed && say("missing", { what, setting }));
  if (!parsePath(value)) say("no_path", { reference: String(value), setting });
};
const name = ({ say }: Checker, value: unknown, what: string, setting: string) => {
  if (isEmpty(value)) return say("missing", { what, setting });
  if (!NAME.test(String(value)) || !parsePath(value)) say("wrong", { what, setting });
};
const seconds = ({ say }: Checker, value: unknown, setting: string, least: number) => {
  if (isEmpty(value)) return say("missing", { what: "The time", setting });
  if (typeof value !== "number" || !(value >= least && value <= DAY)) say("wrong", { what: "The time", setting });
};
const choice = ({ say }: Checker, value: unknown, choices: string[], what: string, setting: string) => {
  if (!isEmpty(value) && !choices.includes(value as string)) say("wrong", { what, setting });
};
const tests = (checker: Checker, value: unknown, setting: string) => {
  const list = rows(value);
  if (!list.length) checker.say("missing", { what: "A question", setting });
  for (const { value: asked, is, than } of list) {
    if (isEmpty(asked)) checker.say("missing", { what: "The value to look at", setting });
    if (!TESTS.includes(is)) checker.say("missing", { what: "The question", setting });
    else if (!ALONE.includes(is) && isEmpty(than)) checker.say("missing", { what: "What to compare with", setting });
  }
};
const holds = ({ match, tests: list }: Settings, look: Look) => {
  const one = (test: Settings) => passes(fill(test, look) as Test);
  return match === "any" ? rows(list).some(one) : rows(list).every(one);
};
const MATCH = ["all", "any"];
const PER = ["device", "flow"];
const lineOf = ({ per }: Settings) => (per === "flow" ? "flow" : "device");
/** Several things can be remembered for one device, such as one for each channel. */
const memory = (what: string, { group }: Settings, look: Look) =>
  [what, isEmpty(group) ? "" : JSON.stringify(fill(group, look) ?? null)].join(" ");

// ---------- fields
/** The groups of fields that a step is about: the message itself, `payload`, or `payload*`. */
const placesIn = (message: unknown, wanted: string[]) => {
  if (!wanted.length) return [""];
  return wanted.flatMap((place) => {
    if (!place.endsWith("*")) return [place];
    const start = place.slice(0, -1);
    const names = isObject(message) ? Object.keys(message).filter((key) => key.startsWith(start)) : [];
    return names.map((key) => (parsePath(key)?.length === 1 ? key : `[${JSON.stringify(key)}]`));
  });
};
/** Some devices write the readings as text inside the message. */
const fieldsAt = (message: unknown, place: string) => {
  const value = readField(message, place);
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

const fields: StepKind = {
  check(settings, checker) {
    const { say, warn, highlight } = checker;
    const renames = rows(settings.rename);
    if (!renames.length) say("missing", { what: "A field", setting: "rename" });
    for (const place of texts(settings.in)) {
      field(checker, place.replace(/\*$/, "x"), "The place", "in");
    }
    choice(checker, settings.others, ["keep", "drop"], "What happens to the others", "others");
    for (const { from, highlight: id, to } of renames) {
      if (id !== undefined) highlight(id);
      else if (isEmpty(from)) say("missing", { what: "The field", setting: "rename" });
      if (isEmpty(to)) say("missing", { what: "The new name", setting: "rename" });
      else if (typeof to !== "string" || ["__proto__", "constructor", "prototype"].includes(to)) {
        say("wrong", { what: "The new name", setting: "rename" });
      }
    }
    const names = renames.map(({ to }) => to).filter((to) => !isEmpty(to));
    for (const twice of new Set(names.filter((one, i) => names.indexOf(one) !== i))) {
      warn("shared_name", { name: String(twice), setting: "rename" });
    }
  },
  run(settings, { item, meaning, warn }) {
    const renames = rows(settings.rename);
    const namesFor = (key: string) => renames.filter(({ from }) => from === key).map(({ to }) => to as string);
    // The name in this message depends on the device. Several sensors give several values.
    const byMeaning = new Map(
      renames
        .filter(({ highlight }) => highlight !== undefined)
        .flatMap(({ highlight, to }) =>
          meaning(highlight).map(({ parameter, value }, i) => [parameter, { to: i ? `${to}_${i + 1}` : to, value }] as const),
        ),
    );
    const places = placesIn(item.message, texts(settings.in));
    let { message } = item;
    const groups = places.filter((place) => {
      const found = isObject(fieldsAt(message, place));
      if (!found) warn("no_fields", { field: place || "the message" });
      return found;
    });
    groups.forEach((place, i) => {
      const made = new Map<string, unknown>();
      const lost = new Set<string>();
      const put = (key: string, value: unknown) => {
        if (made.has(key)) lost.add(key);
        made.set(key, value);
      };
      for (const [key, value] of Object.entries(fieldsAt(message, place) as object)) {
        const meant = byMeaning.get(key);
        const names = namesFor(key);
        if (meant) {
          put(meant.to, meant.value);
          byMeaning.delete(key);
        }
        for (const to of names) put(to, value);
        if (!meant && !names.length && settings.others !== "drop") put(key, value);
      }
      // Found deeper in the message, or renamed by a step before this one.
      if (i === groups.length - 1) for (const { to, value } of byMeaning.values()) put(to, value);
      for (const key of lost) warn("same_name", { name: key });
      message = writeField(message, place, Object.fromEntries(made));
    });
    return [{ item: { ...item, message } }];
  },
};

const set: StepKind = {
  check(settings, checker) {
    const values = rows(settings.set);
    const gone = Array.isArray(settings.remove) ? settings.remove : [];
    if (!values.length && !gone.length) checker.say("missing", { what: "A field", setting: "set" });
    for (const one of values) {
      field(checker, one.field, "The field", "set");
      if (one.value === undefined) checker.say("missing", { what: "The value", setting: "set" });
    }
    for (const one of gone) field(checker, one, "The field", "remove");
    const names = values.map((one) => one.field).filter((one) => !isEmpty(one));
    for (const twice of new Set(names.filter((one, i) => names.indexOf(one) !== i))) {
      checker.warn("same_name", { name: String(twice), setting: "set" });
    }
  },
  run(settings, { item, look }) {
    let { message } = item;
    for (const { field: place, value } of rows(settings.set)) {
      const filled = fill(value, look);
      if (filled !== undefined) message = writeField(message, place, filled);
    }
    for (const place of texts(settings.remove)) message = removeField(message, place);
    return [{ item: { ...item, message } }];
  },
};

// ---------- decoding
const NUMBERS: Record<string, [string, number]> = {
  uint8: ["UInt8", 1],
  int8: ["Int8", 1],
  uint16: ["UInt16", 2],
  int16: ["Int16", 2],
  uint32: ["UInt32", 4],
  int32: ["Int32", 4],
  float: ["Float", 4],
  double: ["Double", 8],
};
const readPart = (bytes: Buffer, { at, type, order, scale = 1, offset = 0 }: Settings) => {
  const [kind, size] = NUMBERS[type];
  if (at + size > bytes.length) throw new Error(`it has ${bytes.length} bytes, and byte ${at + size} is needed`);
  const how = `read${kind}${size === 1 ? "" : order === "little" ? "LE" : "BE"}` as "readUInt16LE";
  // Without the noise that multiplying adds behind the comma.
  return Number((bytes[how](at) * scale + offset).toPrecision(12));
};
const HEX = /^(?:[\da-f]{2})*$/i;
const BASE64 = /^[\w+/-]*={0,2}$/;

const decode: StepKind = {
  check(settings, checker) {
    const { say } = checker;
    field(checker, settings.field, "The field", "field", false);
    field(checker, settings.to, "The place for the result", "to", false);
    if (!["json", "base64", "hex"].includes(settings.as)) say("missing", { what: "How it is written", setting: "as" });
    for (const part of rows(settings.parts)) {
      if (isEmpty(part.name)) say("missing", { what: "The name", setting: "parts" });
      const fine =
        Object.hasOwn(NUMBERS, part.type) &&
        Number.isInteger(part.at) &&
        part.at >= 0 &&
        ["scale", "offset"].every((key) => part[key] === undefined || Number.isFinite(part[key]));
      if (!fine) say("wrong", { what: `"${part.name ?? ""}"`, setting: "parts" });
    }
  },
  run(settings, { item }) {
    const { field: place = "", as, to = place } = settings;
    const shown = place || "the message";
    const text = readField(item.message, place);
    if (typeof text !== "string") throw new Stop("not_text", { field: shown });
    const result = () => {
      if (as === "json") return JSON.parse(text) as unknown;
      const tidy = text.replace(/\s/g, "");
      if (!(as === "hex" ? HEX : BASE64).test(tidy)) throw new Error(`it isn't ${as}`);
      const bytes = Buffer.from(tidy, as);
      const parts = rows(settings.parts);
      if (!parts.length) return bytes.toString();
      return Object.fromEntries(parts.map((part) => [part.name, readPart(bytes, part)]));
    };
    try {
      return [{ item: { ...item, message: writeField(item.message, to, result()) } }];
    } catch (error) {
      if (error instanceof Stop) throw error;
      throw new Stop("not_decoded", { field: shown, reason: (error as Error).message });
    }
  },
};

const code: StepKind = {
  async check({ code: text }, checker) {
    if (typeof text !== "string" || !text.trim()) return checker.say("missing", { what: "The code", setting: "code" });
    await checker.code(text);
  },
  async run({ code: text }, { item, code: run }) {
    const message = await run(text, item);
    return message === null ? [] : [{ item: { ...item, message } }];
  },
};

// ---------- directing
const condition: StepKind = {
  outs: () => ["yes", "no"],
  check(settings, checker) {
    choice(checker, settings.match, MATCH, "All or any", "match");
    tests(checker, settings.tests, "tests");
  },
  run: (settings, { item, look }) => [{ out: holds(settings, look) ? "yes" : "no", item }],
};

const paths: StepKind = {
  outs: ({ paths: list }) => [...rows(list).map(({ id }) => String(id)), "other"],
  check(settings, checker) {
    const list = rows(settings.paths);
    if (!list.length) checker.say("missing", { what: "A path", setting: "paths" });
    choice(checker, settings.take, ["first", "every"], "The first or every", "take");
    const ids = list.map(({ id }) => id);
    if (ids.some((id, i) => !NAME.test(String(id)) || id === "other" || ids.indexOf(id) !== i)) {
      checker.say("wrong", { what: "The name of a path", setting: "paths" });
    }
    for (const path of list) {
      choice(checker, path.match, MATCH, "All or any", "paths");
      tests(checker, path.tests, "paths");
    }
  },
  run(settings, { item, look }) {
    const right = rows(settings.paths).filter((path) => holds(path, look));
    const taken = settings.take === "every" ? right : right.slice(0, 1);
    return taken.length ? taken.map(({ id }) => ({ out: id, item })) : [{ out: "other", item }];
  },
};

const each: StepKind = {
  gives: ({ keep }) => (isEmpty(keep) ? [] : [keep]),
  check(settings, checker) {
    if (isEmpty(settings.list)) checker.say("missing", { what: "The list", setting: "list" });
    if (!isEmpty(settings.keep)) name(checker, settings.keep, "The name", "keep");
  },
  run({ list, keep }, { item, look }) {
    const value = fill(list, look);
    const all = isObject(value) ? Object.entries(value).map(([key, one]) => ({ key, value: one })) : value;
    if (!Array.isArray(all)) throw new Stop("not_list");
    if (all.length > MOST_ITEMS) throw new Stop("too_many", { most: MOST_ITEMS });
    const found = isEmpty(keep) ? item.found : { ...item.found, [keep]: item.message };
    return all.map((message) => ({ item: { message, found } }));
  },
};

const differs = (now: unknown, before: unknown, difference: unknown) =>
  typeof difference === "number" && typeof now === "number" && typeof before === "number"
    ? Math.abs(now - before) >= difference
    : JSON.stringify(now) !== JSON.stringify(before);

const changed: StepKind = {
  check(settings, checker) {
    for (const key of ["difference", "minutes"]) {
      const value = settings[key];
      if (!isEmpty(value) && !(typeof value === "number" && value > 0)) {
        checker.say("wrong", { what: key === "minutes" ? "The time" : "The difference", setting: key });
      }
    }
  },
  async run(settings, { item, look, now, recall, remember }) {
    const { values, difference, minutes } = settings;
    const current = Array.isArray(values) && values.length ? values.map((one) => fill(one, look) ?? null) : [item.message];
    const key = memory("changed", settings, look);
    const before = (await recall(key)) as { values: unknown[]; at: number } | null;
    const moved = !before || current.some((one, i) => differs(one, before.values[i], difference));
    const longAgo = !!before && minutes > 0 && now - before.at >= minutes * 60_000;
    if (!moved && !longAgo) return [];
    remember(key, { values: current, at: now });
    return [{ item }];
  },
};

const wait: StepKind = {
  check: (settings, checker) => seconds(checker, settings.seconds, "seconds", 1),
  run: (settings, { park }) => (park({ kind: "wait", seconds: settings.seconds }), []),
};

const pace: StepKind = {
  check(settings, checker) {
    seconds(checker, settings.seconds, "seconds", 0.1);
    choice(checker, settings.per, PER, "For each device or for all", "per");
    choice(checker, settings.others, ["wait", "drop"], "What happens to the others", "others");
  },
  run(settings, { park }) {
    const others = settings.others === "drop" ? "drop" : "wait";
    park({ kind: "pace", seconds: settings.seconds, line: lineOf(settings), others });
    return [];
  },
};

const collect: StepKind = {
  forgets: (settings) =>
    lineOf(settings) === "flow" ? ["device", "received", "found", "highlight"] : ["received", "found", "highlight"],
  check(settings, checker) {
    seconds(checker, settings.seconds, "seconds", 1);
    const { count } = settings;
    if (!isEmpty(count) && !(Number.isInteger(count) && count > 1 && count <= MOST_ITEMS)) {
      checker.say("wrong", { what: "How many", setting: "count" });
    }
    choice(checker, settings.per, PER, "For each device or for all", "per");
  },
  run(settings, { park }) {
    park({ kind: "collect", seconds: settings.seconds, count: settings.count ?? undefined, line: lineOf(settings) });
    return [];
  },
};

// ---------- looking up
const ask: StepKind = {
  outs: () => ["", "failed"],
  gives: ({ as }) => [as],
  check(settings, checker) {
    checker.connection(settings, "ask");
    name(checker, settings.as, "The name for the answer", "as");
  },
  async run(settings, { item, ask: put, park, leads }) {
    const answer = await put(settings);
    const known = (value: unknown) => ({ ...item, found: { ...item.found, [settings.as]: value } });
    if ("answer" in answer) return [{ item: known(answer.answer) }];
    if (answer.again) return park({ kind: "again", seconds: answer.again }), [];
    if (leads("failed")) return [{ out: "failed", item: known({ problem: answer.reason }) }];
    throw new Stop("failed", { reason: answer.reason });
  },
};

const remember: StepKind = {
  gives: ({ as }) => [as],
  check(settings, checker) {
    if (settings.value === undefined) checker.say("missing", { what: "The value", setting: "value" });
    name(checker, settings.as, "The name for the last value", "as");
  },
  async run(settings, { item, look, now, recall, remember: keep }) {
    const key = memory("remember", settings, look);
    const before = (await recall(key)) ?? null;
    const value = fill(settings.value, look);
    // A message without the value doesn't wipe out the last one.
    if (value !== undefined && value !== null) keep(key, { value, at: new Date(now).toISOString() });
    return [{ item: { ...item, found: { ...item.found, [settings.as]: before } } }];
  },
};

/** The message, and what was found on the way, or one value. It goes on as it is. */
const log: StepKind = {
  check: () => {},
  run({ value }, { item, look, log: write }) {
    if (isEmpty(value)) write(item.message, Object.keys(item.found).length ? item.found : undefined);
    else write(fill(value, look));
    return [{ item }];
  },
};

/**
 * What goes on behind a step that sends: what the other system answered. Out
 * of a list each item goes on by itself, unless the step keeps it `whole`.
 */
export const partsOf = (answer: unknown, whole = false): unknown[] => {
  if (isEmpty(answer)) return [];
  if (whole || !Array.isArray(answer)) return [answer];
  if (answer.length > MOST_ITEMS) throw new Stop("too_many", { most: MOST_ITEMS });
  return answer;
};
/** One that says nothing took it, so the message goes on as it was sent. */
export const behindSending = ({ whole }: Settings, answer: unknown, sent: unknown): unknown[] =>
  isEmpty(answer) ? [sent] : partsOf(answer, whole === true);

const send: StepKind = {
  // Nothing goes on while it runs, but only once it has arrived.
  check: (settings, checker) => checker.connection(settings, "send"),
  run: (settings, { send: put }) => (put(settings), []),
};

export const STEPS: Record<FlowStepKind, StepKind> = {
  fields,
  set,
  decode,
  code,
  condition,
  paths,
  each,
  changed,
  wait,
  pace,
  collect,
  ask,
  remember,
  log,
  send,
};
export const outsOf = ({ kind, settings }: FlowStep) => STEPS[kind].outs?.(settings) ?? [""];

// ---------- the values for an action of a connection
/** With what the message says in it, and without what the definition doesn't ask for. */
export const fillAction = ({ fields: wanted = [] }: ServiceAction, values: Settings, look: Look) =>
  Object.fromEntries(
    wanted.flatMap(({ key, kind, optional, default: usual }) => {
      const given = isEmpty(values[key]) ? usual : values[key];
      if (isEmpty(given)) return [];
      const text = String(given);
      const value =
        kind === "path"
          ? fillAll(text, look, encodeURIComponent)
          : kind === "topic"
            ? fillAll(text, look, (part) => part)
            : fill(given, look);
      if (isEmpty(value)) {
        if (optional || kind === "json") return [[key, value ?? null]];
        throw new Stop("no_value", { reference: references(given)[0] ?? key });
      }
      return [[key, kind === "number" ? Number(value) : value]];
    }),
  );
