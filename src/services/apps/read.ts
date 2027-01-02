import { readFileSync } from "node:fs";
import { HttpError, In } from "@similie/ellipsies";
import { CommandDescription, DeviceSensor, DeviceSensorSetting, Highlight, Sensor } from "../../models";
import type { CommandInput, ProblemDetail, ProblemKind } from "../../models/types";
import { forAgents } from "../agents/functions";
import { namesOn } from "../agents/look";
import { conflict, refuse } from "../check";
import { closest } from "../commands";
import { COLUMNS, type Found, FROM_DEVICES, lastMessages, type Message, MINE, ONLINE, query } from "../fleet";
import { NOT_READINGS } from "../readings";
import { type Asked, cursorIn, cursorOf, limitIn, momentIn, only, type Page, pageOf, textIn, yesNoIn } from "./asked";
import { inShort, type InShort, isLate, knownAbout, type Reading, readingOf, type Value, valuesOf } from "./reading";
import type { App } from "./who";

/**
 * What an app can read. Programs count on these names and shapes, so they only
 * ever get more. Whatever has to change in another way needs a new version of
 * the address. The same types are in the SDK, in `src/types.ts`.
 */

const missing = (what: string): never => {
  throw new HttpError(404, what);
};
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;
const ANY = /^[^]*$/;

const { version } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
export const about = ({ id, name, may, sites }: App) => ({
  app: { id, name, may, sites },
  hyphen: { version: version as string },
  now: new Date().toISOString(),
});

// ---------- sites, profiles and highlights
export type Site = { id: string; name: string; timezone: string; notes: string | null; devices: number; online: number };
export const sites = ({ sites: mine }: App) =>
  query<Site>(
    `SELECT "s"."id", "s"."name", "s"."timezone", "s"."notes", count("d"."id")::int AS "devices",
            (count("d"."id") FILTER (WHERE ${ONLINE}))::int AS "online"
       FROM "site" "s" LEFT JOIN "device" "d" ON "d"."site" = "s"."id" LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
      WHERE $1::uuid[] IS NULL OR "s"."id" = ANY($1)
      GROUP BY "s"."id" ORDER BY lower("s"."name"), "s"."id"`,
    [mine],
  );

export type Profile = { id: string; name: string; devices: number };
/** Those of its devices. The whole fleet also has some that nothing uses yet. */
export const profiles = ({ sites: mine }: App) =>
  query<Profile>(
    `SELECT "p"."id", "p"."name", count("d"."id")::int AS "devices"
       FROM "device_profile" "p" LEFT JOIN "device" "d" ON "d"."profile" = "p"."id" AND ${MINE}
      GROUP BY "p"."id" HAVING $1::uuid[] IS NULL OR count("d"."id") > 0
      ORDER BY lower("p"."name"), "p"."id"`,
    [mine],
  );

export type ShownHighlight = { id: string; name: string; unit: string; decimals: number };
export const highlights = async (): Promise<ShownHighlight[]> =>
  (await Highlight.find({ order: { position: "ASC", name: "ASC" } })).map(({ id, name, unit, decimals }) => ({
    id: id as string,
    name,
    unit,
    decimals,
  }));

// ---------- devices
export type ShownDevice = {
  id: string;
  identity: string;
  name: string;
  notes: string | null;
  site: { id: string; name: string; timezone: string } | null;
  profile: { id: string; name: string } | null;
  online: boolean;
  /** When it was last heard. */
  heardAt: string | null;
  lat: number | null;
  lng: number | null;
  /** In metres above the sea: typed in, or measured by the device with GPS. */
  elevation: number | null;
};
export const shown = (found: Found): ShownDevice => ({
  id: found.id,
  identity: found.identity,
  name: found.name,
  notes: found.notes || null,
  site: found.site_id ? { id: found.site_id, name: found.site!, timezone: found.timezone! } : null,
  profile: found.profile_id && found.profile ? { id: found.profile_id, name: found.profile } : null,
  online: found.online,
  heardAt: found.heard?.toISOString() ?? null,
  lat: found.lat,
  lng: found.lng,
  elevation: found.elevation,
});

/** By its identity, its id or its exact name. */
export const deviceNamed = async (app: App, text: string): Promise<Found> => {
  const found = await query<Found>(
    `SELECT ${COLUMNS} ${FROM_DEVICES} WHERE ${MINE}
        AND ("d"."identity" = $2 OR "d"."id"::text = lower($2) OR lower("d"."name") = lower($2))
      ORDER BY "d"."identity" LIMIT 11`,
    [app.sites, text],
  );
  const exact = found.find(({ identity, id }) => identity === text || id === text.toLowerCase());
  if (exact || found.length === 1) return exact ?? found[0];
  if (!found.length) return missing(`There is no device "${text}"`);
  return conflict(`Several devices are called "${text}". Use the identity of one: ${found.map(({ identity }) => identity).join(", ")}`);
};

const FILTERS = ["device", "site", "profile", "online", "text"];
/** By id or exact name, and only of what this app may see. */
const SITE = { table: "site", what: "site", mine: `"t"."id" = ANY($1)` };
const PROFILE = {
  table: "device_profile",
  what: "profile",
  mine: `EXISTS (SELECT 1 FROM "device" "d" WHERE "d"."profile" = "t"."id" AND "d"."site" = ANY($1))`,
};
const idsOf = async (app: App, { table, what, mine }: typeof SITE, text: string) => {
  const found = await query<{ id: string }>(
    `SELECT "t"."id" FROM "${table}" "t" WHERE ($1::uuid[] IS NULL OR ${mine})
        AND ("t"."id"::text = lower($2) OR lower("t"."name") = lower($2))`,
    [app.sites, text],
  );
  return found.length ? found.map(({ id }) => id) : missing(`There is no ${what} "${text}"`);
};
export const filtered = async (app: App, asked: Asked) => {
  const values: unknown[] = [app.sites];
  const where = [MINE];
  const add = (condition: (place: string) => string, value: unknown) => where.push(condition(`$${values.push(value)}`));
  const [device, site, profile, text] = ["device", "site", "profile", "text"].map((name) => textIn(asked, name));
  const online = yesNoIn(asked, "online");
  if (device) add((id) => `"d"."id" = ${id}`, (await deviceNamed(app, device)).id);
  if (site) add((ids) => `"d"."site" = ANY(${ids}::uuid[])`, await idsOf(app, SITE, site));
  if (profile) add((ids) => `"d"."profile" = ANY(${ids}::uuid[])`, await idsOf(app, PROFILE, profile));
  if (online !== undefined) add((is) => `${ONLINE} = ${is}`, online);
  if (text) {
    add((part) => `("d"."name" ILIKE ${part} OR "d"."identity" ILIKE ${part})`, `%${text.replace(/[\\%_]/g, "\\$&")}%`);
  }
  return { where, values, add };
};
/** By id or exact name. */
export const highlightsCalled = (all: Highlight[], text: string) => {
  const found = all.filter(({ id, name }) => id === text.toLowerCase() || name.toLowerCase() === text.toLowerCase());
  return found.length ? found : missing(`There is no highlight "${text}"`);
};
/** Only the devices that can measure one of these. */
export const thatMeasure = ({ values, where }: Awaited<ReturnType<typeof filtered>>, highlights: Highlight[]) => {
  const sources = highlights.flatMap((one) => one.sources);
  values.push(sources.flatMap(({ profile }) => profile ?? []), sources.flatMap(({ sensor }) => sensor ?? []));
  const [profiles, sensors] = [values.length - 1, values.length];
  where.push(
    `("d"."profile" = ANY($${profiles}::uuid[]) OR EXISTS (SELECT 1 FROM "device_sensor" "h" WHERE "h"."device" = "d"."id" AND "h"."sensor" = ANY($${sensors}::uuid[])))`,
  );
};
/** One page of devices, by name. */
const somePage = async ({ where, values }: Awaited<ReturnType<typeof filtered>>, asked: Asked, limit: number) => {
  const after = cursorIn(asked, [ANY, ANY]);
  const all = [...values, ...(after ?? [])];
  const on = after ? ` AND (lower("d"."name"), "d"."identity") > ($${all.length - 1}, $${all.length})` : "";
  return query<Found & { sorted: string }>(
    `SELECT ${COLUMNS}, lower("d"."name") AS "sorted" ${FROM_DEVICES} WHERE ${where.join(" AND ")}${on}
      ORDER BY lower("d"."name"), "d"."identity" LIMIT ${limit + 1}`,
    all,
  );
};
const afterDevice = ({ sorted, identity }: { sorted: string; identity: string }) => cursorOf(sorted, identity);

export const devices = async (app: App, asked: Asked): Promise<Page<ShownDevice>> => {
  only(asked, ...FILTERS, "limit", "cursor");
  const limit = limitIn(asked, 100, 500);
  return pageOf(await somePage(await filtered(app, asked), asked, limit), limit, shown, afterDevice);
};

export type ShownFunction = {
  name: string;
  description: string | null;
  /** What it takes, once somebody described it under Functions in Command Center. */
  input: Partial<CommandInput> | null;
  /** What people are asked before they run it. */
  warning: string | null;
  /** False when only people may run it. */
  forApps: boolean;
};
export type DeviceDetails = ShownDevice & {
  sensors: { key: string; name: string | null; nickname: string | null }[];
  functions: ShownFunction[];
  variables: { name: string; description: string | null; unit: string | null }[];
  /** The open ones. */
  problems: Problem[];
};
export const device = async (app: App, text: string, asked: Asked): Promise<DeviceDetails> => {
  only(asked);
  const found = await deviceNamed(app, text);
  const mine = { device: found.id };
  const [sensors, settings, has, descriptions, open] = await Promise.all([
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
    namesOn(found.identity),
    CommandDescription.find(),
    problems(app, { device: found.identity, limit: "100" }),
  ]);
  const kinds = sensors.length ? await Sensor.findBy({ id: In(sensors.map(({ sensor }) => sensor)) as any }) : [];
  const describe = (type: string, name: string) => closest(descriptions, type, name, found.profile_id);
  return {
    ...shown(found),
    sensors: sensors.map(({ key, sensor }) => ({
      key,
      name: kinds.find(({ id }) => id === sensor)?.name ?? null,
      nickname: settings.find((setting) => setting.key === key)?.nickname ?? null,
    })),
    functions: (has?.functions ?? []).map((name) => {
      const about = describe("Function", name);
      return {
        name,
        description: about?.description || null,
        input: about?.input ?? null,
        warning: about?.confirm || null,
        // The same ones that somebody closed for agents.
        forApps: forAgents(about) !== "never",
      };
    }),
    variables: (has?.variables ?? []).map((name) => {
      const about = describe("Variable", name);
      return { name, description: about?.description || null, unit: about?.input.unit || null };
    }),
    problems: open.items,
  };
};

// ---------- readings
type Stored = Message & { moment: string };
const MICROSECOND = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;

/** What one device sent, a page at a time, by when it came in. */
export const readings = async (app: App, text: string, asked: Asked): Promise<Page<Reading>> => {
  only(asked, "from", "to", "order", "limit", "cursor");
  const [from, to, limit] = [momentIn(asked, "from"), momentIn(asked, "to"), limitIn(asked, 100, 500)];
  const order = textIn(asked, "order") ?? "newest";
  if (!["newest", "oldest"].includes(order)) refuse('"order" is newest or oldest');
  const [after, id] = cursorIn(asked, [MICROSECOND, UUID]) ?? [];
  const [than, sorted] = order === "newest" ? ["<", "DESC"] : [">", "ASC"];
  const found = await deviceNamed(app, text);
  const rows = await query<Stored>(
    `SELECT "id", "device", "topic", "payload", "created_at",
            to_char("created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "moment"
       FROM "device_streams"
      WHERE "device" = $1 AND "topic" NOT LIKE ALL($2)
        AND ($3::timestamptz IS NULL OR "created_at" >= $3) AND ($4::timestamptz IS NULL OR "created_at" < $4)
        AND ($5::timestamptz IS NULL OR ("created_at" ${than}= $5 AND ("created_at" ${than} $5 OR "id" ${than} $6::uuid)))
      ORDER BY "created_at" ${sorted}, "id" ${sorted} LIMIT ${limit + 1}`,
    [found.identity, NOT_READINGS, from ?? null, to ?? null, after ?? null, id ?? null],
  );
  const { highlights, own } = await knownAbout([found]);
  const mine = own(found);
  return pageOf(rows, limit, (row) => readingOf(row, highlights, mine), ({ moment, id }) => cursorOf(moment, id));
};

export type LatestValue = Value & Pick<Reading, "measuredAt" | "receivedAt" | "late" | "maintenance">;
export type Latest = {
  device: ShownDevice;
  /** The newest of each highlight. Some devices send their values in several messages. */
  values: LatestValue[];
  /** The newest message, whole. */
  reading: Reading | null;
};
/** What each device measured last. What came in late only counts when there is nothing else. */
export const latest = async (app: App, asked: Asked): Promise<Page<Latest>> => {
  only(asked, ...FILTERS, "highlight", "limit", "cursor");
  const limit = limitIn(asked, 50, 200);
  const chosen = textIn(asked, "highlight");
  const about = await filtered(app, asked);
  if (chosen) thatMeasure(about, highlightsCalled(await Highlight.find(), chosen));
  const found = await somePage(about, asked, limit);
  const here = found.slice(0, limit);
  const [{ highlights: all, own }, messages] = await Promise.all([
    knownAbout(here),
    here.length ? lastMessages(here.map(({ identity }) => identity)) : [],
  ]);
  const highlights = chosen ? highlightsCalled(all, chosen) : all;
  return pageOf(
    found,
    limit,
    (one) => {
      const mine = own(one);
      const last = messages
        .filter(({ device }) => device === one.identity)
        .map((message) => ({ message, reading: readingOf(message, highlights, mine) }))
        .sort((a, b) => Number(a.reading.late) - Number(b.reading.late));
      const values = new Map<string, LatestValue>();
      for (const { reading } of last) {
        const { measuredAt, receivedAt, late, maintenance, content } = reading;
        for (const { from, shown } of valuesOf(highlights, mine, content)) {
          if (!values.has(from)) values.set(from, { ...shown, measuredAt, receivedAt, late, maintenance });
        }
      }
      const order = highlights.map(({ id }) => id as string);
      return {
        device: shown(one),
        values: [...values.values()].sort((a, b) => order.indexOf(a.highlight) - order.indexOf(b.highlight)),
        reading: last[0]?.reading ?? null,
      };
    },
    afterDevice,
  );
};

// ---------- problems
export type Problem = {
  id: string;
  device: InShort;
  kind: ProblemKind;
  startedAt: string;
  /** Null while it is open. */
  endedAt: string | null;
  detail: Omit<ProblemDetail, "together">;
};
type OneProblem = Pick<Found, "identity" | "name" | "site_id"> & {
  id: string;
  device: string;
  kind: ProblemKind;
  detail: ProblemDetail;
  started_at: Date;
  ended_at: Date | null;
  moment: string;
};
const problemOf = ({ id, device, identity, name, site_id, kind, detail, started_at, ended_at }: OneProblem): Problem => {
  const { together: _together, ...rest } = detail ?? {};
  return {
    id,
    device: inShort({ id: device, identity, name, site_id }),
    kind,
    startedAt: started_at.toISOString(),
    endedAt: ended_at?.toISOString() ?? null,
    detail: rest,
  };
};
/** What stops devices from doing their job, the newest first. Never about the values that they measure. */
export const problems = async (app: App, asked: Asked): Promise<Page<Problem>> => {
  only(asked, "device", "site", "profile", "open", "limit", "cursor");
  const limit = limitIn(asked, 100, 500);
  const open = yesNoIn(asked, "open") ?? true;
  const { where, values } = await filtered(app, asked);
  if (open) where.push(`"o"."ended_at" IS NULL`);
  const after = cursorIn(asked, [MICROSECOND, UUID]);
  if (after) {
    values.push(...after);
    where.push(`("o"."started_at", "o"."id") < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
  }
  const rows = await query<OneProblem>(
    `SELECT "o"."id", "o"."kind", "o"."detail", "o"."started_at", "o"."ended_at", "d"."id" AS "device", "d"."identity", "d"."name", "d"."site" AS "site_id",
            to_char("o"."started_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "moment"
       FROM "device_problem" "o" JOIN "device" "d" ON "d"."id" = "o"."device" LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
      WHERE ${where.join(" AND ")} ORDER BY "o"."started_at" DESC, "o"."id" DESC LIMIT ${limit + 1}`,
    values,
  );
  return pageOf(rows, limit, problemOf, ({ moment, id }) => cursorOf(moment, id));
};
