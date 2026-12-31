import { createHash } from "node:crypto";
import { HttpError } from "@similie/ellipsies";
import { CommandDescription, Highlight } from "../../models";
import { EVENT_KINDS, type EventDetail, type EventKind } from "../../models/types";
import { conflict, onlyKnown, refuse } from "../check";
import { closest } from "../commands";
import { lastPlace, newsAfter } from "../events";
import { COLUMNS, type Found, FROM_DEVICES, query } from "../fleet";
import type { Asked } from "./asked";
import { type Order, orderOf } from "./orders";
import { filtered, highlightsCalled, type Problem, type ShownDevice, shown, thatMeasure } from "./read";
import { inShort, knownAbout, type Reading, readingOf } from "./reading";
import type { App } from "./who";

/**
 * A program that listens asks "what is new?" again and again, and says how far
 * it is done. Hyphen remembers that place under the name of the listener and
 * answers as soon as there is something, or after a while with nothing. So an
 * event can come twice, when the program stopped in the middle, but not never.
 */

export type AppEvent = {
  /** To recognise one that comes twice. It is also a place that the program can be done with. */
  id: string;
  /** When Hyphen noticed it. */
  at: string;
} & (
  | { kind: "reading" | "heartbeat"; data: Reading }
  /** The device as it is now, except that it is online or not as it was then. */
  | { kind: "online" | "offline"; data: ShownDevice }
  | { kind: "problem"; data: Problem }
  /** What came of an order that this app gave. */
  | { kind: "answer"; data: Order }
);
export type News = {
  events: AppEvent[];
  /** What to be done with, once these events are. */
  place: string;
  /** It was away for so long that events in between are gone. */
  gap: { from: string; to: string } | null;
};

// ---------- what a program says
const MOST_EVENTS = 500;
const LONGEST_WAIT = 25;
const NAME = /^[\w.-]{1,60}$/;
const PLACE = /^(\d{1,18})(-[\da-f]{8})?$/;

const nameIn = (name: string) =>
  NAME.test(name) ? name : refuse("The name of a listener has up to 60 letters, digits, dots, dashes or underscores");
const numberIn = (body: Asked, name: string, usual: number, most: number): number => {
  const value = body[name] ?? usual;
  const fits = typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= most;
  return fits ? value : refuse(`"${name}" is a whole number from 0 to ${most}`);
};
const readBody = (given: unknown) => {
  if (!given || typeof given !== "object" || Array.isArray(given)) return refuse("Say what to listen to");
  const body = given as Asked;
  onlyKnown(body, ["by", "done", "kinds", "site", "profile", "device", "highlight", "limit", "wait"], "This");
  const { by, done, kinds } = body;
  if (typeof by !== "string" || !/^[\w-]{8,60}$/.test(by)) return refuse('"by" is a text that this run of the program made up');
  const place = typeof done === "string" ? PLACE.exec(done)?.[1] : undefined;
  if (done !== undefined && place === undefined) return refuse('"done" is the id of an event, or the "place" of an answer');
  const known = Array.isArray(kinds) && kinds.length && kinds.every((kind) => EVENT_KINDS.includes(kind));
  if (!known) return refuse(`"kinds" has at least one of ${EVENT_KINDS.join(", ")}`);
  return {
    by,
    done: place,
    kinds: kinds as EventKind[],
    limit: numberIn(body, "limit", 100, MOST_EVENTS),
    wait: numberIn(body, "wait", LONGEST_WAIT, LONGEST_WAIT) * 1000,
    device: body.device,
    site: body.site,
    profile: body.profile,
    highlight: body.highlight,
  };
};
type Asking = ReturnType<typeof readBody>;

// ---------- the place
const MOST_LISTENERS = 20;
type Row = { place: string; lost_place: string | null; lost_from: Date | null; lost_to: Date | null };
const change = async (set: string, where: string, values: unknown[]) => {
  const [rows] = await query<any>(
    `UPDATE "event_listener" SET "heard_at" = now(), ${set} WHERE "app" = $1 AND "name" = $2 AND ${where} RETURNING *`,
    values,
  );
  return (rows as unknown as Row[])[0] as Row | undefined;
};
const isThere = async ({ id }: App, name: string) =>
  (await query(`SELECT 1 FROM "event_listener" WHERE "app" = $1 AND "name" = $2`, [id, name])).length > 0;

const taken = (name: string): never => {
  throw new HttpError(410, `Another program listens as "${name}" now. Give each one a name of its own, or both miss events.`);
};

/** A new one starts from now on. One that is known goes on where it was. */
const start = async (app: App, name: string, by: string): Promise<Row> => {
  const [{ others }] = await query<{ others: number }>(
    `SELECT count(*)::int AS "others" FROM "event_listener" WHERE "app" = $1 AND "name" <> $2`,
    [app.id, name],
  );
  if (others >= MOST_LISTENERS && !(await isThere(app, name))) {
    conflict(`An app has ${MOST_LISTENERS} listeners at most. End one that isn't used any more`);
  }
  const [row] = await query<Row>(
    `INSERT INTO "event_listener" ("app", "name", "holder", "place", "given", "heard_at", "created_at", "updated_at")
     SELECT $1, $2, $3, "now"."place", "now"."place", now(), now(), now()
       FROM (SELECT COALESCE(max("place"), 0) AS "place" FROM "event") "now"
     ON CONFLICT ("app", "name") DO UPDATE SET "holder" = $3, "heard_at" = now()
     RETURNING *`,
    [app.id, name, by],
  );
  return row;
};

/**
 * It can only be done with what it got. A higher place is from before somebody
 * put back a backup of the database, and events have new places since then. That
 * is also when the name can belong to a run that ended long ago.
 */
const goOn = async (app: App, name: string, by: string, done: string): Promise<Row> =>
  (await change(
    `"holder" = $3, "place" = CASE WHEN $4::bigint <= "given" THEN GREATEST("place", $4::bigint) ELSE "place" END`,
    `("holder" = $3 OR "heard_at" < now() - interval '2 minutes')`,
    [app.id, name, by, done],
  )) ?? ((await isThere(app, name)) ? taken(name) : start(app, name, by));

const missed = ({ place, lost_place }: Row) => lost_place !== null && BigInt(lost_place) > BigInt(place);

// ---------- the events
/** So many places in one look. More would take long for one that listens to little. */
const FAR = 20_000n;
/** So long it looks for the next one when it is far behind, before it says how far it came. */
const PATIENCE = 5000;

type Happened = Found & {
  place: string;
  kind: EventKind;
  detail: EventDetail | null;
  at: Date;
  message: string | null;
  topic: string;
  payload: Buffer;
  received: Date;
};

const filterOf = async (app: App, { device, site, profile, highlight }: Asking) => {
  const about = await filtered(app, { device, site, profile });
  if (highlight === undefined) return { about };
  if (typeof highlight !== "string") return refuse('"highlight" is one text');
  const wanted = highlightsCalled(await Highlight.find(), highlight);
  thatMeasure(about, wanted);
  return { about, only: wanted.map(({ id }) => id) };
};
type Filter = Awaited<ReturnType<typeof filterOf>>;

const between = (app: App, { about: { where, values } }: Filter, kinds: EventKind[], after: bigint, upTo: bigint, limit: number) => {
  const all = [...values, app.id, kinds, String(after), String(upTo)];
  const [me, k, a, u] = [3, 2, 1, 0].map((back) => `$${all.length - back}`);
  return query<Happened>(
    `SELECT ${COLUMNS}, "e"."place", "e"."kind", "e"."detail", "e"."created_at" AS "at",
            "m"."id" AS "message", "m"."topic", "m"."payload", "m"."created_at" AS "received"
       ${FROM_DEVICES}
       JOIN "event" "e" ON "e"."device" = "d"."id"
       LEFT JOIN "device_streams" "m" ON "m"."id" = "e"."message"
      WHERE "e"."place" > ${a}::bigint AND "e"."place" <= ${u}::bigint AND "e"."kind" = ANY(${k}::varchar[]) AND ${where.join(" AND ")}
        AND ("e"."kind" <> 'answer' OR "e"."detail" ->> 'app' = ${me})
      ORDER BY "e"."place" LIMIT ${limit}`,
    all,
  );
};

const show = async (rows: Happened[], only?: Filter["only"]): Promise<AppEvent[]> => {
  const messages = rows.filter(({ message }) => message);
  const { highlights: all, own } = messages.length ? await knownAbout(messages) : { highlights: [], own: undefined };
  const highlights = only ? all.filter(({ id }) => only.includes(id)) : all;
  const descriptions = rows.some(({ kind }) => kind === "answer") ? await CommandDescription.find() : [];
  return rows.flatMap((row): AppEvent[] => {
    const { place, kind, detail, at, message, topic, payload, received } = row;
    const mark = createHash("sha256").update(`${place} ${row.id} ${message} ${at.toISOString()}`).digest("hex");
    const event = { id: `${place}-${mark.slice(0, 8)}`, at: at.toISOString() };
    if (kind === "reading" || kind === "heartbeat") {
      if (!message) return [];
      const data = readingOf({ id: message, device: row.identity, topic, payload, created_at: received }, highlights, own!(row));
      return only && kind === "reading" && !data.values.length ? [] : [{ ...event, kind, data }];
    }
    if (kind === "problem") {
      const { together: _together, ...rest } = detail!.problem!.detail ?? {};
      return [{ ...event, kind, data: { ...detail!.problem!, device: inShort(row), detail: rest } }];
    }
    if (kind === "answer") {
      const order = detail!.order!;
      const about = closest(descriptions, order.actionType, order.actionName, row.profile_id);
      return [{ ...event, kind, data: orderOf(order, inShort(row), about) }];
    }
    return [{ ...event, kind, data: { ...shown(row), online: kind === "online", heardAt: detail!.heardAt! } }];
  });
};

/** `gone` is when nobody waits for the answer any more. */
export const listen = async (app: App, name: string, body: unknown, gone: AbortSignal): Promise<News> => {
  nameIn(name);
  const asking = readBody(body);
  const { by, done, kinds, limit, wait } = asking;
  // Before anything else, so a typing mistake doesn't start a new listener.
  const filter = await filterOf(app, asking);
  const mine = done === undefined ? await start(app, name, by) : await goOn(app, name, by, done);
  const from = BigInt(mine.place);

  const answer = async (events: AppEvent[], upTo: bigint): Promise<News> => {
    const now = await change(
      `"given" = GREATEST("given", $4::bigint, "lost_place")`,
      `"holder" = $3`,
      [app.id, name, by, String(upTo)],
    );
    if (!now) return taken(name);
    // Also when they were removed while this looked for them.
    if (!missed(now) || BigInt(now.lost_place!) <= from) return { events, place: String(upTo), gap: null };
    return {
      events: [],
      place: now.lost_place!,
      gap: { from: now.lost_from!.toISOString(), to: now.lost_to!.toISOString() },
    };
  };
  if (!limit || missed(mine)) return answer([], from);

  const [until, patience] = [Date.now() + wait, Date.now() + PATIENCE];
  let after = from;
  for (;;) {
    const last = await lastPlace();
    while (after < last) {
      const upTo = last - after > FAR ? after + FAR : last;
      const rows = await between(app, filter, kinds, after, upTo, limit);
      after = rows.length === limit ? BigInt(rows[limit - 1].place) : upTo;
      const events = await show(rows, filter.only);
      if (events.length || Date.now() > patience) return answer(events, after);
    }
    const left = until - Date.now();
    if (left <= 0 || gone.aborted) return answer([], after);
    await newsAfter(after, left, gone);
  }
};

// ---------- its listeners
export type ShownListener = {
  name: string;
  /** When its program asked last. */
  heardAt: string;
  /** Since when something waits that it isn't done with. Null when there is nothing. */
  behindSince: string | null;
};
export const listeners = async ({ id }: App): Promise<ShownListener[]> =>
  (
    await query<{ name: string; heard: Date; behind: Date | null }>(
      `SELECT "l"."name", "l"."heard_at" AS "heard",
              CASE WHEN "l"."lost_place" > "l"."place" THEN "l"."lost_from"
                   ELSE (SELECT "e"."created_at" FROM "event" "e" WHERE "e"."place" > "l"."place" ORDER BY "e"."place" LIMIT 1) END AS "behind"
         FROM "event_listener" "l" WHERE "l"."app" = $1 ORDER BY "l"."name"`,
      [id],
    )
  ).map(({ name, heard, behind }) => ({ name, heardAt: heard.toISOString(), behindSince: behind?.toISOString() ?? null }));

/** With this name it starts from then on the next time. */
export const endListener = async ({ id }: App, name: string) => {
  const [rows] = await query<any>(`DELETE FROM "event_listener" WHERE "app" = $1 AND "name" = $2 RETURNING "name"`, [id, name]);
  if (!(rows as unknown as unknown[]).length) throw new HttpError(404, `There is no listener "${name}"`);
  return { name };
};
