import { createHash } from "node:crypto";
import { DataSourceRegistry, type EntityManager } from "@similie/ellipsies";
import { Highlight } from "../../models";
import type { Counted } from "../../models/reading-hour";
import { isLate, measuredAt } from "../apps/reading";
import { lastPlace } from "../events";
import { isMaintenance } from "../fleet";
import { asNumber, valuesIn } from "../flows/meaning";
import { NOT_READINGS, parse } from "../readings";
import { gridOf, HOUR, hourStart, MINUTE, zoneOf } from "./clock";

/**
 * A year of a device can be half a million messages. Each hour is counted once
 * and kept, so that looking back is quick. New messages come from the row of
 * events, and older ones from what is stored, each exactly once.
 */

// ---------- what counts
/** A clock can be a little ahead. Further than this it is wrong. */
const AHEAD = 5 * MINUTE;
export type Stored = { id: string; topic: string; payload: Buffer; created_at: Date };

/**
 * When it was measured. A device that kept it for later says so, and when its
 * clock was wrong nobody can tell any more. Otherwise it came right away.
 */
export const momentOf = (content: unknown, received: Date) => {
  const said = measuredAt(content, +received);
  const at = said ? Date.parse(said) : NaN;
  if (at <= +received + AHEAD) return { at, said: true };
  return isLate(content) ? null : { at: +received, said: false };
};

/** HyphenOS sends it when a sensor is silent. */
const USUAL = -9999;
const NAMES = 200;
/** The database can't keep a name with these in it. */
const ODD = /[\p{Cc}\p{Cs}]/u;
const numbersIn = (content: unknown) =>
  [...valuesIn(content)]
    .map(([name, raw]): [string, number] => [name, asNumber(raw)])
    .filter(([name, value]) => Math.abs(value) < 1e100 && name.length <= 100 && !ODD.test(name));

export type Hour = { hour: number; readings: number; seen: Set<number>; late: string[]; values: Map<string, Counted> };
const markOf = (at: number, numbers: [string, number][]) =>
  createHash("sha1").update(JSON.stringify([at, numbers])).digest().readInt32BE();
const tidy = (value: number) => Number(value.toPrecision(12));

const count = (hour: Hour, numbers: [string, number][], apart: Set<number>) => {
  hour.readings++;
  for (const [name, value] of numbers) {
    let one = hour.values.get(name);
    if (!one) {
      if (hour.values.size >= NAMES) continue;
      hour.values.set(name, (one = [0, 0, null, null]));
    }
    if (apart.has(value)) {
      one[4] = { ...one[4], [value]: (one[4]?.[value] ?? 0) + 1 };
      continue;
    }
    one[0]++;
    one[1] += value;
    one[2] = Math.min(one[2] ?? value, value);
    one[3] = Math.max(one[3] ?? value, value);
  }
};

type Fill = { id: string; device: string; identity: string; zone: string; apart: number[] };
/** Adds messages to the hours they belong to. */
const add = async (db: EntityManager, { id, zone, apart }: Fill, messages: Stored[]) => {
  const found = messages.flatMap((message) => {
    if (isMaintenance(message.topic)) return [];
    const content = parse(message.payload);
    const moment = content && momentOf(content, message.created_at);
    const numbers = moment ? numbersIn(content) : [];
    return moment && numbers.length ? [{ message, moment, numbers, hour: hourStart(zone, moment.at) }] : [];
  });
  if (!found.length) return;
  const rows: { hour: Date; readings: number; seen: number[]; late: string[]; values: Record<string, Counted> }[] = await db.query(
    `SELECT "hour", "readings", "seen", "late", "values" FROM "reading_hour" WHERE "fill" = $1 AND "hour" = ANY($2)`,
    [id, [...new Set(found.map(({ hour }) => hour))].map((hour) => new Date(hour))],
  );
  const hours = new Map<number, Hour>(
    rows.map((row) => [
      +row.hour,
      { ...row, hour: +row.hour, seen: new Set(row.seen), values: new Map(Object.entries(row.values)) },
    ]),
  );
  const marks = new Set(apart);
  const changed = new Set<Hour>();
  for (const { message, moment, numbers, hour: at } of found) {
    const hour = hours.get(at) ?? { hour: at, readings: 0, seen: new Set(), late: [], values: new Map() };
    hours.set(at, hour);
    if (moment.said) {
      const mark = markOf(moment.at, numbers);
      if (hour.seen.has(mark)) continue;
      hour.seen.add(mark);
    }
    if (+message.created_at >= at + HOUR + AHEAD) hour.late.push(message.id);
    count(hour, numbers, marks);
    changed.add(hour);
  }
  const keep = [...changed].map(({ hour, readings, seen, late, values }) => ({
    hour: new Date(hour).toISOString(),
    readings,
    seen: [...seen],
    late,
    values: Object.fromEntries([...values].map(([name, [n, sum, ...rest]]) => [name, [n, tidy(sum), ...rest]])),
  }));
  await db.query(
    `INSERT INTO "reading_hour" ("fill", "hour", "readings", "seen", "late", "values")
     SELECT $1, "n".* FROM jsonb_to_recordset($2::jsonb) AS "n" ("hour" timestamptz, "readings" integer, "seen" integer[], "late" uuid[], "values" jsonb)
     ON CONFLICT ("fill", "hour") DO UPDATE
       SET "readings" = EXCLUDED."readings", "seen" = EXCLUDED."seen", "late" = EXCLUDED."late", "values" = EXCLUDED."values"`,
    [id, JSON.stringify(keep)],
  );
};

// ---------- one at a time
/** Any number that nothing else in this database uses for a lock. */
const LOCK = 1798443307;
/** All of it or nothing. Undefined when another copy of Hyphen is at it. */
const alone = <T>(work: (db: EntityManager) => Promise<T>): Promise<T | undefined> =>
  DataSourceRegistry.getInstance().dataSource.transaction(async (db) => {
    const [{ mine }] = await db.query(`SELECT pg_try_advisory_xact_lock($1) AS "mine"`, [LOCK]);
    return mine ? work(db) : undefined;
  });

const AT_ONCE = 2000;
const FILLS = `SELECT "f"."id", "f"."device", "f"."place", "f"."zone", "f"."apart", "d"."identity",
    "f"."upto_at"::text AS "uptoAt", "f"."upto_id" AS "uptoId"
  FROM "reading_fill" "f" JOIN "device" "d" ON "d"."id" = "f"."device"`;
/** The time as text, because a date here only knows milliseconds. */
type Row = Fill & { place: string; uptoAt: string | null; uptoId: string | null };

// ---------- new messages
/** True when there is more. */
const countNew = () =>
  alone(async (db) => {
    const [at]: { id: string; place: string }[] = await db.query(`SELECT "id", "place" FROM "reading_fill" WHERE "device" IS NULL`);
    if (!at) {
      const place = String(await lastPlace());
      await db.query(
        `INSERT INTO "reading_fill" ("device", "place", "created_at", "updated_at") VALUES (NULL, $1, now(), now())`,
        [place],
      );
      return false;
    }
    const news: (Stored & { place: string; about: string; kind: string })[] = await db.query(
      `SELECT "e"."place", "e"."kind", "e"."device" AS "about", "m"."id", "m"."topic", "m"."payload", "m"."created_at"
         FROM "event" "e" LEFT JOIN "device_streams" "m" ON "m"."id" = "e"."message" AND "e"."kind" = 'reading'
        WHERE "e"."place" > $1 ORDER BY "e"."place" LIMIT ${AT_ONCE}`,
      [at.place],
    );
    if (!news.length) return false;
    const readings = news.filter(({ id }) => id);
    const fills: Row[] = await db.query(`${FILLS} WHERE "f"."device" = ANY($1)`, [[...new Set(readings.map(({ about }) => about))]]);
    for (const fill of fills) {
      await add(db, fill, readings.filter(({ about, place }) => about === fill.device && BigInt(place) > BigInt(fill.place)));
    }
    await db.query(`UPDATE "reading_fill" SET "place" = $2, "updated_at" = now() WHERE "id" = $1`, [at.id, news.at(-1)!.place]);
    return news.length === AT_ONCE;
  });

// ---------- what is stored already
/** Every value that means "no reading" for some highlight. */
const valuesApart = async () => {
  const highlights = await Highlight.find({ select: { id: true, sources: true } });
  const all = highlights.flatMap(({ sources }) => sources.flatMap(({ noReading = [] }) => noReading));
  return [...new Set([USUAL, ...all.map(asNumber).filter(Number.isFinite)])].sort((a, b) => a - b);
};

/** One that isn't done, or a new one for a device that needs it. Who was heard last comes first. */
const nextFill = async (db: EntityManager): Promise<Row | undefined> => {
  // What came in meanwhile is only known for a while, so an old one starts again.
  await db.query(`DELETE FROM "reading_fill" WHERE "device" IS NOT NULL AND "done_at" IS NULL AND "created_at" < now() - interval '1 day'`);
  const [open]: Row[] = await db.query(`${FILLS} WHERE "f"."done_at" IS NULL ORDER BY "f"."created_at" LIMIT 1`);
  if (open) return open;
  const apart = await valuesApart();
  const devices: { id: string; hours: number | null; site: string | null; zone: string | null; apart: number[] }[] = await db.query(
    `SELECT "d"."id", "d"."tz_offset_hours" AS "hours", "s"."timezone" AS "site", "f"."zone", "f"."apart"
       FROM "device" "d" LEFT JOIN "site" "s" ON "s"."id" = "d"."site" LEFT JOIN "reading_fill" "f" ON "f"."device" = "d"."id"
      ORDER BY "f"."id" IS NOT NULL, "d"."last_touched" DESC NULLS LAST`,
  );
  const next = devices.find(
    ({ site, hours, zone, apart: before }) =>
      zone === null || gridOf(zone) !== gridOf(zoneOf(site, hours)) || apart.some((value) => !before.includes(value)),
  );
  if (!next) return undefined;
  const [{ id }] = await db.query(
    `INSERT INTO "reading_fill" ("device", "place", "zone", "apart", "created_at", "updated_at") VALUES ($1, $2, $3, $4, now(), now()) RETURNING "id"`,
    [next.id, String(await lastPlace()), zoneOf(next.site, next.hours), apart],
  );
  return (await db.query(`${FILLS} WHERE "f"."id" = $1`, [id]))[0];
};

/** The one before goes, except for hours from before the messages that are still there. */
const finish = async (db: EntityManager, { id, device }: Fill) => {
  await db.query(
    `INSERT INTO "reading_hour" ("fill", "hour", "readings", "seen", "late", "values")
     SELECT $1, "h"."hour", "h"."readings", "h"."seen", "h"."late", "h"."values"
       FROM "reading_hour" "h" JOIN "reading_fill" "f" ON "f"."id" = "h"."fill"
      WHERE "f"."device" = $2 AND "f"."id" <> $1
        AND "h"."hour" + interval '1 hour' <= COALESCE((SELECT min("hour") FROM "reading_hour" WHERE "fill" = $1), 'infinity')`,
    [id, device],
  );
  await db.query(`DELETE FROM "reading_fill" WHERE "device" = $2 AND "id" <> $1`, [id, device]);
  await db.query(`UPDATE "reading_fill" SET "done_at" = now(), "updated_at" = now() WHERE "id" = $1`, [id]);
};

/** True when there is more. */
const fillSome = () =>
  alone(async (db) => {
    const fill = await nextFill(db);
    if (!fill) return false;
    const messages: (Stored & { exactly: string })[] = await db.query(
      `SELECT "id", "topic", "payload", "created_at", "created_at"::text AS "exactly" FROM "device_streams"
        WHERE "device" = $1 AND "topic" NOT LIKE ALL($2) AND "created_at" >= $3::timestamptz AND ("created_at", "id") > ($3::timestamptz, $4::uuid)
        ORDER BY "created_at", "id" LIMIT ${AT_ONCE}`,
      [fill.identity, NOT_READINGS, fill.uptoAt ?? "-infinity", fill.uptoId ?? "00000000-0000-0000-0000-000000000000"],
    );
    // These come as events.
    const later: { message: string }[] = await db.query(
      `SELECT "message" FROM "event" WHERE "place" > $1 AND "device" = $2 AND "kind" = 'reading'`,
      [fill.place, fill.device],
    );
    const skip = new Set(later.map(({ message }) => message));
    await add(db, fill, messages.filter(({ id }) => !skip.has(id)));
    if (messages.length < AT_ONCE) {
      await finish(db, fill);
      return true;
    }
    const { id, exactly } = messages.at(-1)!;
    await db.query(`UPDATE "reading_fill" SET "upto_at" = $2::timestamptz, "upto_id" = $3, "updated_at" = now() WHERE "id" = $1`, [fill.id, exactly, id]);
    return true;
  });

const WORK_FOR = 50_000;
/** Every minute, by one copy of Hyphen at a time. It leaves half of the time to others. */
export const countHours = async () => {
  const end = Date.now() + WORK_FOR;
  for (let more: boolean | undefined = true; more && Date.now() < end; ) {
    const start = Date.now();
    while (Date.now() < end && (await countNew()));
    more = await fillSome();
    if (more) await new Promise((resolve) => setTimeout(resolve, Date.now() - start));
  }
};
