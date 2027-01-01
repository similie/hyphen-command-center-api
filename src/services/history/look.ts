import { DataSourceRegistry, type EntityManager, NotFoundError } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import { Device, DeviceSensor, DeviceSensorSetting, Highlight, Site } from "../../models";
import { FROM_PROFILE } from "../../models/device-sensor-setting";
import type { Counted } from "../../models/reading-hour";
import type { HighlightDisplay, HighlightSource, OverTime } from "../../models/types";
import { isId, refuse } from "../check";
import { isMaintenance } from "../fleet";
import { asNumber, type KnownDevice, meaningOf, nameOf, namesFor } from "../flows/meaning";
import { NOT_READINGS, parse } from "../readings";
import { DAY, dateAt, HOUR, hourStart, MINUTE, startOfDate, zoneOf } from "./clock";
import { momentOf, type Stored } from "./hours";

/** Looking back at one reading of a device. Days, weeks, months and years are those of the place it is at. */
export const RANGES = ["day", "week", "month", "year"] as const;
export type Range = (typeof RANGES)[number];
type Step = "reading" | "hour" | "day" | "month";

export type History = {
  device: string;
  reading: string;
  range: Range;
  /** The first day, such as "2026-12-01". Null for the latest: the last 24 hours, 7 or 30 days, or 12 months. */
  on: string | null;
  /** What to ask for to go back. Null when there is nothing before. */
  before: string | null;
  /** The same to go on. "now" is the latest, and null when this is it. */
  after: string | null;
  zone: string;
  from: number;
  to: number;
  overTime: OverTime;
  /** How long one point stands for. A "reading" is a moment. */
  step: Step;
  /** One for each step, or for each reading. A value is null when there was none. */
  at: number[];
  value: (number | null)[];
  /** Only for an average of several readings. */
  low?: (number | null)[];
  high?: (number | null)[];
  /** For all of it together. Null when there is nothing. */
  whole: { value: number; low: number | null; high: number | null } | null;
  /** Older messages are still being counted, so there can be more soon. */
  filling: boolean;
};

// ---------- which days
/** The first day of a day, a week, a month or a year, `n` of them further on. */
const turn = (range: Range, date: number, n = 0) => {
  const day = new Date(date);
  const [y, m] = [day.getUTCFullYear(), day.getUTCMonth()];
  if (range === "day") return date + n * DAY;
  // A week starts on Monday.
  if (range === "week") return date - ((day.getUTCDay() + 6) % 7) * DAY + n * 7 * DAY;
  return range === "month" ? Date.UTC(y, m + n, 1) : Date.UTC(y + n, 0, 1);
};
const written = (date: number) => new Date(date).toISOString().slice(0, 10);
const readDate = (on: unknown) => {
  if (on === undefined || on === "now") return undefined;
  const date = typeof on === "string" && /^\d{4}-\d\d-\d\d$/.test(on) ? Date.parse(on) : NaN;
  // Otherwise the 31st of February is in March.
  return date >= Date.UTC(2015, 0) && written(date) === on ? date : refuse('"on" is a day, such as 2026-12-31');
};

const STEPS: Record<OverTime, Record<Range, Step>> = {
  average: { day: "reading", week: "hour", month: "day", year: "day" },
  total: { day: "hour", week: "day", month: "day", year: "month" },
};
const LATEST: Record<Range, (today: number) => number> = {
  day: (today) => today,
  week: (today) => today - 6 * DAY,
  month: (today) => today - 29 * DAY,
  year: (today) => turn("month", today, -11),
};

const windowOf = (zone: string, range: Range, step: Step, date: number | undefined, now: number) => {
  const starts = (day: number) => startOfDate(zone, day);
  const today = dateAt(zone, now);
  if (date !== undefined) {
    if (date > today) return refuse("That day is still to come");
    const first = turn(range, date);
    return { first, from: starts(first), to: starts(turn(range, first, 1)) };
  }
  const thisHour = hourStart(zone, now);
  if (range === "day") return step === "hour" ? { from: thisHour - 23 * HOUR, to: thisHour + HOUR } : { from: now - DAY, to: now };
  const from = starts(LATEST[range](today));
  if (step === "hour") return { from, to: thisHour + HOUR };
  return { from, to: starts(step === "month" ? turn("month", today, 1) : today + DAY) };
};

/** When each step starts. */
const startsOf = (zone: string, step: Step, from: number, to: number) => {
  const starts: number[] = [];
  if (step === "hour") for (let at = from; at < to; at += HOUR) starts.push(at);
  else for (let date = dateAt(zone, from); startOfDate(zone, date) < to; ) {
    starts.push(startOfDate(zone, date));
    date = step === "day" ? date + DAY : turn("month", date, 1);
  }
  return starts;
};

// ---------- which reading
export type Meaning = {
  highlight: Highlight;
  /** What this device calls it, and how it shows it. */
  name: string;
  show: HighlightDisplay;
  source: HighlightSource;
  own: KnownDevice;
  from: string;
  names: string[];
  scale: number;
  offset: number;
};
export const knownOf = async (device: Device): Promise<KnownDevice> => {
  const mine = { device: device.id as string };
  const [sensors, settings] = await Promise.all([
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
  ]);
  return { profile: device.profile, sensors, settings };
};
/** Command Center makes the same id: the highlight, the sensor on the device and the parameter of the source. */
export const meaningIn = async (device: Device, reading: unknown, known?: KnownDevice): Promise<Meaning> => {
  const [, id, sensorKey, key] = (typeof reading === "string" && /^(\S+) (\S+) (.+)$/s.exec(reading)) || refuse("Say which reading");
  const [highlight, own] = await Promise.all([isId(id) ? Highlight.findOneBy({ id: id as UUID }) : null, known ?? knownOf(device)]);
  const { sensors, settings } = own;
  const sensor = sensors.find((one) => one.key === sensorKey)?.sensor;
  const source = highlight?.sources.find((one) =>
    one.key === key && (sensorKey === FROM_PROFILE ? one.profile && one.profile === device.profile : sensor && one.sensor === sensor),
  );
  const setting = settings.find((one) => one.key === sensorKey);
  const set = setting?.overrides[key] ?? {};
  const show = set.show ?? highlight?.show;
  if (!highlight || !source || !show || show === "hidden") throw new NotFoundError("This device has no such reading");
  const siblings = [...new Set(sensors.filter((one) => one.sensor === sensor).map((one) => one.key))];
  return {
    highlight,
    name: nameOf(highlight, source, set, setting, sensorKey, siblings.length > 1),
    show,
    source,
    own,
    from: `${sensorKey} ${key}`,
    names: sensorKey === FROM_PROFILE ? [key] : namesFor(key, sensorKey, siblings),
    scale: set.scale ?? source.scale ?? 1,
    offset: set.offset ?? source.offset ?? 0,
  };
};

// ---------- values
type Values = { at: number; count: number; sum: number; low: number; high: number };

/** An hour gets its meaning here. What is "no reading" for other highlights can be a value of this one. */
const meant = (at: number, counted: Counted, { source, scale, offset }: Meaning): Values | undefined => {
  let [count, sum, low, high] = [counted[0], counted[1], counted[2] ?? Infinity, counted[3] ?? -Infinity];
  const none = (source.noReading ?? []).map(asNumber);
  for (const [raw, times] of Object.entries(counted[4] ?? {})) {
    const value = Number(raw);
    if (none.includes(value)) continue;
    [count, sum, low, high] = [count + times, sum + value * times, Math.min(low, value), Math.max(high, value)];
  }
  if (!count) return undefined;
  const ends = [low * scale + offset, high * scale + offset];
  return { at, count, sum: sum * scale + offset * count, low: Math.min(...ends), high: Math.max(...ends) };
};

/** Each hour counts the same, or an hour with many readings would outweigh the others. */
const together = (hours: Values[], overTime: OverTime) => {
  if (!hours.length) return null;
  const sum = (of: (hour: Values) => number) => hours.reduce((all, hour) => all + of(hour), 0);
  if (overTime === "total") return { value: sum((hour) => hour.sum), low: null, high: null };
  return {
    value: sum((hour) => hour.sum / hour.count) / hours.length,
    low: Math.min(...hours.map(({ low }) => low)),
    high: Math.max(...hours.map(({ high }) => high)),
  };
};

const hoursBetween = async (db: EntityManager, fill: string, from: number, to: number, meaning: Meaning) => {
  const rows: { hour: Date; found: (Counted | null)[] }[] = await db.query(
    `SELECT "hour", (SELECT jsonb_agg("values" -> "n" ORDER BY "i") FROM unnest($4::varchar[]) WITH ORDINALITY AS "name" ("n", "i")) AS "found"
       FROM "reading_hour" WHERE "fill" = $1 AND "hour" >= $2 AND "hour" < $3 ORDER BY "hour"`,
    [fill, new Date(from), new Date(to), meaning.names],
  );
  return rows.flatMap(({ hour, found }) => {
    const counted = found.find(Boolean);
    return (counted && meant(+hour, counted, meaning)) || [];
  });
};

/** More than a graph can show one by one. */
const MOST = 5000;
/** A message can be a little early or late. Later than this it is in the list of its hour. */
const AROUND = 5 * MINUTE;
/** The readings themselves, or nothing when there are too many. */
const momentsBetween = async (db: EntityManager, device: Device, fill: string | undefined, from: number, to: number, { highlight, own, from: place }: Meaning) => {
  const near: Stored[] = await db.query(
    `SELECT "id", "topic", "payload", "created_at" FROM "device_streams"
      WHERE "device" = $1 AND "created_at" >= $2 AND "created_at" < $3 AND "topic" NOT LIKE ALL($4) LIMIT ${MOST + 1}`,
    [device.identity, new Date(from - AROUND), new Date(to + AROUND), NOT_READINGS],
  );
  const late: Stored[] = fill
    ? await db.query(
        `SELECT "id", "topic", "payload", "created_at" FROM "device_streams"
          WHERE "id" IN (SELECT unnest("late") FROM "reading_hour" WHERE "fill" = $1 AND "hour" > $2 AND "hour" < $3) LIMIT ${MOST + 1}`,
        [fill, new Date(from - HOUR), new Date(to)],
      )
    : [];
  const messages = [...new Map([...near, ...late].map((one) => [one.id, one])).values()].sort((a, b) => +a.created_at - +b.created_at);
  if (messages.length > MOST) return undefined;
  const found = new Map<string, { at: number; value: number | null }>();
  for (const { topic, payload, created_at } of messages) {
    const content = isMaintenance(topic) ? null : parse(payload);
    const moment = content && momentOf(content, created_at);
    if (!moment || moment.at < from || moment.at >= to) continue;
    const mine = meaningOf(highlight, own, content).find((one) => one.from === place);
    // Some devices send the same one twice.
    if (mine) found.set(`${moment.at} ${mine.value}`, { at: moment.at, value: mine.value });
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
};

// ---------- all of it
type Asked = { device: Device; zone: string; range: Range; date?: number; now: number; reading: string; meaning: Meaning };
const lookIn = async (db: EntityManager, { device, zone, range, date, now, reading, meaning }: Asked): Promise<History> => {
  const [fill]: { id: string; done: boolean }[] = await db.query(
    `SELECT "id", "done_at" IS NOT NULL AS "done" FROM "reading_fill" WHERE "device" = $1 ORDER BY "done_at" NULLS LAST LIMIT 1`,
    [device.id],
  );

  const { overTime, decimals } = meaning.highlight;
  let step = STEPS[overTime][range];
  let { first, from, to } = windowOf(zone, range, step, date, now);
  const moments = step === "reading" ? await momentsBetween(db, device, fill?.id, from, to, meaning) : undefined;
  if (step === "reading" && !moments) {
    step = "hour";
    ({ from, to } = windowOf(zone, range, step, date, now));
  }

  // One more than they can show says nothing, and takes long on a slow connection.
  const short = (value: number) => Number(value.toFixed(Math.min(decimals + 2, 10)));
  const known = <T extends number | null>(value: T) => (value === null ? value : short(value));
  let points: Pick<History, "at" | "value" | "low" | "high">;
  let whole: ReturnType<typeof together>;
  if (moments) {
    const hours = new Map<number, Values>();
    for (const { at, value } of moments) {
      if (value === null) continue;
      const hour = hourStart(zone, at);
      const one = hours.get(hour) ?? { at: hour, count: 0, sum: 0, low: value, high: value };
      hours.set(hour, { at: hour, count: one.count + 1, sum: one.sum + value, low: Math.min(one.low, value), high: Math.max(one.high, value) });
    }
    points = { at: moments.map(({ at }) => at), value: moments.map(({ value }) => known(value)) };
    whole = together([...hours.values()], overTime);
  } else {
    const hours = fill ? await hoursBetween(db, fill.id, from, to, meaning) : [];
    const at = startsOf(zone, step, from, to);
    let next = 0;
    const steps = at.map((_, i) => {
      const start = next;
      while (next < hours.length && hours[next].at < (at[i + 1] ?? to)) next++;
      return together(hours.slice(start, next), overTime);
    });
    points = { at, value: steps.map((one) => known(one?.value ?? null)) };
    if (overTime === "average") {
      points.low = steps.map((one) => known(one?.low ?? null));
      points.high = steps.map((one) => known(one?.high ?? null));
    }
    whole = together(hours, overTime);
  }

  // The last whole day, week, month or year is the first one back from the latest.
  const lastWhole = turn(range, dateAt(zone, now), -1);
  const back = first === undefined ? lastWhole : turn(range, first, -1);
  const on = first === undefined ? undefined : turn(range, first, 1);
  const [earlier] = fill
    ? await db.query(`SELECT 1 FROM "reading_hour" WHERE "fill" = $1 AND "hour" < $2 LIMIT 1`, [fill.id, new Date(startOfDate(zone, turn(range, back, 1)))])
    : [];
  return {
    device: device.id as string,
    reading,
    range,
    on: first === undefined ? null : written(first),
    before: earlier ? written(back) : null,
    after: on === undefined ? null : on > lastWhole ? "now" : written(on),
    zone,
    from,
    to,
    overTime,
    step,
    ...points,
    whole: whole && { value: short(whole.value), low: known(whole.low), high: known(whole.high) },
    filling: !fill?.done,
  };
};

export const historyOf = async (asked: Record<string, unknown>, now = Date.now()): Promise<History> => {
  if (!isId(asked.device)) return refuse("Say which device");
  const range = RANGES.find((one) => one === asked.range) ?? refuse(`"range" is one of ${RANGES.join(", ")}`);
  const date = readDate(asked.on);
  const device = await Device.findOneBy({ id: asked.device as UUID });
  if (!device) throw new NotFoundError("Device not found");
  const meaning = await meaningIn(device, asked.reading);
  const site = device.site && (await Site.findOneBy({ id: device.site as UUID }));
  const zone = zoneOf(site ? site.timezone : undefined, device.tzOffsetHours);
  // The hours can be made again at this very moment, so all of it has to be from one.
  return DataSourceRegistry.getInstance().dataSource.transaction("REPEATABLE READ", (db) =>
    lookIn(db, { device, zone, range, date, now, reading: asked.reading as string, meaning }),
  );
};
