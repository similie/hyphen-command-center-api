import { type EntityManager, In } from "@similie/ellipsies";
import { Device, type DeviceConfig, DeviceProblem } from "../models";
import type { EventDetail, EventKind } from "../models/types";
import { SILENT_FOR } from "../models/silent-for";
import { FROM_DEVICES, query } from "./fleet";
import { isReading } from "./readings";

/**
 * What programs hear that listen. Each event gets the next place in one long
 * row. Who reads up to a place never looks before it again, so a lower one may
 * never come later, whichever copy of Hyphen wrote it. That is what the lock is
 * for: nobody takes a place before the one before it can be seen.
 */

/** Two numbers, as locks on a text have only one. Nothing else in this database uses these. */
const LOCK = "1798443306, 0";
/** Taken before the places are given out, because those rows need `mine`. Then only the end of the transaction gives it back. */
const mine = `"mine" AS MATERIALIZED (SELECT true AS "locked" FROM pg_advisory_xact_lock(${LOCK}))`;

export const DAYS_KEPT = 30;

/** Nothing for orders and their answers, or what a device says about how it is set up. */
export const eventOf = (topic: string): EventKind | undefined =>
  topic.includes("/Post/Heartbeat") ? "heartbeat" : isReading(topic) ? "reading" : undefined;

export type Kept = { id: string; device: string; topic: string; payload: Buffer; createdAt: Date };
/**
 * Stores a message and its event, both or neither, and nothing for one that is
 * there already. It is one statement, so this program never does something else
 * while it has the lock. The lock needs the length of the id, although it doesn't
 * matter, so that the message always comes first: two copies that store the same
 * one would wait for each other otherwise.
 */
export const keepWithEvent = (kind: EventKind, device: string, { id, device: identity, topic, payload, createdAt }: Kept) =>
  query(
    `WITH "kept" AS (
       INSERT INTO "device_streams" ("id", "device", "topic", "payload", "created_at", "updated_at")
       VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT DO NOTHING RETURNING "id"
     ), "mine" AS MATERIALIZED (
       SELECT "id" FROM "kept" CROSS JOIN LATERAL pg_advisory_xact_lock(${LOCK} * length("id"::text))
     )
     INSERT INTO "event" ("kind", "device", "message", "created_at") SELECT $6, $7, "id", $5 FROM "mine"`,
    [id, identity, topic, payload, createdAt, kind, device],
  );

type News = { kind: EventKind; device: string; detail: EventDetail };
/** The last thing in a transaction, or messages have to wait for the rest of it. */
const add = async (db: EntityManager, news: News[]) => {
  if (!news.length) return;
  // If this program stops right here, the database doesn't wait for it.
  await db.query(`SET LOCAL idle_in_transaction_session_timeout = '10s'`);
  await db.query(
    `WITH ${mine}
     INSERT INTO "event" ("kind", "device", "detail", "created_at")
     SELECT "n"."kind", "n"."device", "n"."detail", now()
       FROM "mine", ROWS FROM (jsonb_to_recordset($1::jsonb) AS ("kind" varchar, "device" uuid, "detail" jsonb)) WITH ORDINALITY AS "n"
      WHERE "mine"."locked" ORDER BY "n"."ordinality"`,
    [JSON.stringify(news)],
  );
};

/** Problems that started or ended, as they are now. */
export const addProblems = async (db: EntityManager, ids: string[]) => {
  if (!ids.length) return;
  const problems = await db.findBy(DeviceProblem, { id: In(ids) as any });
  await add(
    db,
    problems.map(({ id, device, kind, detail, startedAt, endedAt }) => {
      const problem = {
        id: id as string,
        kind,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt?.toISOString() ?? null,
        detail,
      };
      return { kind: "problem", device, detail: { problem } };
    }),
  );
};

/** What came of an order that an app gave, for that app only. */
export const addAnswer = async (db: EntityManager, order: DeviceConfig, app: string) => {
  const device = await db.findOneBy(Device, { identity: order.identity });
  if (!device) return;
  const { id, actionType, actionName, data, value, state, sentCount, sentAt, meta, createdAt } = order as DeviceConfig & { createdAt: Date };
  const kept = {
    id: id as string,
    actionType,
    actionName,
    data,
    value: value ?? null,
    state,
    sentCount,
    sentAt: sentAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    meta,
  };
  await add(db, [{ kind: "answer", device: device.id as string, detail: { app, order: kept } }]);
};

/**
 * Which devices went silent or came back since this was asked last. Every
 * minute, by one copy at a time. It has nothing to do with the problem
 * "offline", which people can switch off or which goes on after a short break.
 * `since` is from when on Hyphen itself was listening.
 */
export const addTurns = async (db: EntityManager, since: number) => {
  const turned: { kind: "online" | "offline"; device: string; heard: Date }[] = await db.query(
    `SELECT "now"."kind", "d"."id" AS "device", "d"."last_touched" AS "heard"
       ${FROM_DEVICES}
       JOIN LATERAL (SELECT CASE WHEN "d"."last_touched" > now() - ${SILENT_FOR} THEN 'online'
                                 WHEN GREATEST("d"."last_touched", $1::timestamptz) <= now() - ${SILENT_FOR} THEN 'offline' END AS "kind") "now" ON true
       LEFT JOIN LATERAL (SELECT "e"."kind" FROM "event" "e" WHERE "e"."device" = "d"."id" AND "e"."kind" IN ('online', 'offline')
                           ORDER BY "e"."place" DESC LIMIT 1) "before" ON true
      WHERE "d"."last_touched" IS NOT NULL AND "now"."kind" IS NOT NULL AND "now"."kind" IS DISTINCT FROM "before"."kind"
      ORDER BY "d"."last_touched"`,
    [new Date(since)],
  );
  await add(
    db,
    turned.map(({ kind, device, heard }) => ({ kind, device, detail: { heardAt: heard.toISOString() } })),
  );
};

// ---------- what is there
/** Zero when nothing happened yet. */
export const lastPlace = async () => {
  const [{ last }] = await query<{ last: string }>(`SELECT COALESCE(max("place"), 0) AS "last" FROM "event"`, []);
  return BigInt(last);
};

const LOOK_EVERY = 500;
const waiting = new Set<{ after: bigint; wake: () => void }>();
let looking = false;
/** One look for all who wait in this copy, and none when nobody does. */
const look = async () => {
  if (looking) return;
  looking = true;
  while (waiting.size) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY));
    // Whoever waits asks again after a while, so a moment without the database doesn't matter.
    const last = await lastPlace().catch(() => 0n);
    for (const one of waiting) if (last > one.after) one.wake();
  }
  looking = false;
};
/** Until something is after this place, the time is over, or nobody wants to know any more. */
export const newsAfter = (after: bigint, ms: number, gone: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (gone.aborted) return resolve();
    const wake = () => {
      clearTimeout(late);
      waiting.delete(one);
      gone.removeEventListener("abort", wake);
      resolve();
    };
    const one = { after, wake };
    const late = setTimeout(wake, ms);
    gone.addEventListener("abort", wake);
    waiting.add(one);
    look();
  });

// ---------- what is too old
const AT_ONCE = 5000;
/**
 * Every hour. A listener that wasn't done with them is told from when until
 * when it missed something. What stays is whether each device was online the
 * last time, or nobody would notice when it comes back after a long time.
 */
export const forgetEvents = async () => {
  for (let from = "0"; ; ) {
    const [{ last, until, count }] = await query<{ last: string | null; until: Date; count: number }>(
      `SELECT max("place") AS "last", max("created_at") AS "until", count(*)::int AS "count"
         FROM (SELECT "place", "created_at" FROM "event" WHERE "place" > $1 ORDER BY "place" LIMIT ${AT_ONCE}) "old"
        WHERE "created_at" < now() - make_interval(days => ${DAYS_KEPT})
          -- Hyphen listens too, to count the hours.
          AND "place" <= COALESCE((SELECT "place" FROM "reading_fill" WHERE "device" IS NULL), "place")`,
      [from],
    );
    if (!last) return;
    // Together, so that whoever finds them gone also finds that it was told.
    await query(
      `WITH "told" AS (
         UPDATE "event_listener" "l"
            SET "lost_place" = $1, "lost_to" = $2,
                "lost_from" = CASE WHEN "l"."lost_place" > "l"."place" THEN "l"."lost_from"
                                   ELSE (SELECT "e"."created_at" FROM "event" "e" WHERE "e"."place" > "l"."place" ORDER BY "e"."place" LIMIT 1) END
          WHERE "l"."place" < $1 AND ("l"."lost_place" IS NULL OR "l"."lost_place" < $1)
       )
       DELETE FROM "event" "e" WHERE "e"."place" <= $1
          AND ("e"."kind" NOT IN ('online', 'offline')
               OR NOT EXISTS (SELECT 1 FROM "device" "d" WHERE "d"."id" = "e"."device")
               OR EXISTS (SELECT 1 FROM "event" "n" WHERE "n"."device" = "e"."device" AND "n"."kind" IN ('online', 'offline') AND "n"."place" > "e"."place"))`,
      [last, until],
    );
    if (count < AT_ONCE) return;
    from = last;
  }
};
/** A name that nobody used for a year. */
export const forgetListeners = () =>
  query(`DELETE FROM "event_listener" WHERE "heard_at" < now() - interval '1 year'`, []);
