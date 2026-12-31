import type { EntityManager } from "@similie/ellipsies";
import { QueueManager, RedisCache } from "@similie/hyphen-command-server-types";
import { SILENT_FOR } from "../models/silent-for";
import type { ProblemDetail, ProblemKind, ProblemLimits } from "../models/types";
import { MqttClientManager } from "../mqtt";
import { endLateOrders } from "./commands";
import { addTurns } from "./events";
import { rulesOf } from "./problem-signs";
import { type Changed, end, type Opening, remembered, saving, start, tell } from "./problems";

/**
 * Every minute, once for all copies of Hyphen: which devices went silent or came
 * back, and which problems managers should hear about.
 */

const MINUTE = 60_000;
/** Problems that start within this time go in one email. */
const TOGETHER_FOR = 10 * MINUTE;
/** So long an email waits to find out whether the whole fleet went silent. */
const WAIT_FOR_FLEET = 60 * MINUTE;
/** Fewer than this can stop at the same moment by chance. */
const SEVERAL = 3;
/** Any number that nothing else in this database uses for a lock. */
const LOCK = 1798443305;

// ---------- when Hyphen itself wasn't listening
const LISTENING = "device-problems:listening";
type Listening = { at: number; since: number; connected: boolean };

const listeningNow = async (): Promise<Listening> => {
  const at = Date.now();
  const before = await RedisCache.get<Listening>(LISTENING);
  const client = MqttClientManager.getClient();
  const connected = !!client && client.connected !== false;
  const missed = !before || at - before.at > 2 * MINUTE || (connected && !before.connected);
  const now = { at, since: missed ? at : before.since, connected };
  await RedisCache.set(LISTENING, now, 24 * 60 * 60);
  return now;
};

// ---------- silent devices
const checkSilence = async (db: EntityManager, since: number, changed: Changed) => {
  // It speaks again, or its profile doesn't call this a problem any more.
  const open: { id: string; kind: ProblemKind; limits: ProblemLimits | null; heard: boolean }[] =
    await db.query(
      `SELECT "o"."id", "o"."kind", "p"."problems" AS "limits", "d"."last_touched" > now() - ${SILENT_FOR} AS "heard"
         FROM "device_problem" "o" JOIN "device" "d" ON "d"."id" = "o"."device"
         LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
        WHERE "o"."ended_at" IS NULL`,
    );
  const isOver = ({ kind, limits, heard }: (typeof open)[number]) =>
    !rulesOf(limits ?? {})[kind].on || (kind === "offline" && heard);
  await end(db, open.filter(isOver).map(({ id }) => id), changed);

  const silent: { id: string; last_touched: Date; limits: ProblemLimits | null; together: boolean }[] =
    await db.query(
      `SELECT "d"."id", "d"."last_touched", "p"."problems" AS "limits",
              -- An email said already that the whole fleet is silent, and it still is.
              EXISTS (SELECT 1 FROM "device_problem" "f"
                       WHERE "f"."kind" = 'offline' AND "f"."ended_at" IS NULL
                         AND "f"."detail"->>'together' = 'true' AND "f"."emailed_at" >= "d"."last_touched") AS "together"
         FROM "device" "d" LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
        WHERE GREATEST("d"."last_touched", $1::timestamptz) <= now() - ${SILENT_FOR}
          AND "d"."last_touched" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "device_problem" "o"
                           WHERE "o"."device" = "d"."id" AND "o"."kind" = 'offline' AND "o"."ended_at" IS NULL)`,
      [new Date(since)],
    );
  const news = silent.filter(({ limits }) => rulesOf(limits ?? {}).offline.on);
  const openings: Opening[] = await Promise.all(
    news.map(async ({ id, last_touched, together }) => {
      const { battery } = await remembered(id);
      const detail = {
        battery: battery?.last,
        batteryUnit: battery?.unit,
        ...(together && { together }),
      };
      return { device: id, kind: "offline", detail, startedAt: +last_touched };
    }),
  );
  await start(db, openings, changed);
  await db.query(
    `UPDATE "device_problem" SET "emailed_at" = now() WHERE "device" = ANY($1) AND "kind" = 'offline' AND "ended_at" IS NULL`,
    [news.filter(({ together }) => together).map(({ id }) => id)],
  );
};

// ---------- emails
/** Command Center writes this, from its settings. */
const EMAILS = "problem-emails";
const NORMALLY: Record<ProblemKind, boolean> = {
  offline: true,
  battery: true,
  no_reading: true,
  signal: false,
  rolled_back: true,
};

type Waiting = {
  id: string;
  kind: ProblemKind;
  sensor: string;
  detail: ProblemDetail;
  startedAt: Date;
  noticedAt: Date;
  device: { id: string; name: string };
  site: { id: string; name: string; timezone: string } | null;
};
/** Nobody has it or heard of it, and not in the last day either. */
const waitingFor = (db: EntityManager): Promise<Waiting[]> =>
  db.query(
    `SELECT "o"."id", "o"."kind", "o"."sensor", "o"."detail", "o"."started_at" AS "startedAt", "o"."noticed_at" AS "noticedAt",
            json_build_object('id', "d"."id", 'name', "d"."name") AS "device",
            CASE WHEN "s"."id" IS NULL THEN NULL
                 ELSE json_build_object('id', "s"."id", 'name', "s"."name", 'timezone', "s"."timezone") END AS "site"
       FROM "device_problem" "o" JOIN "device" "d" ON "d"."id" = "o"."device" LEFT JOIN "site" "s" ON "s"."id" = "d"."site"
      WHERE "o"."ended_at" IS NULL AND "o"."taken_at" IS NULL AND NOT "o"."quiet"
        AND ("o"."emailed_at" IS NULL OR "o"."emailed_at" < "o"."noticed_at")
        AND NOT EXISTS (SELECT 1 FROM "device_problem" "e"
                         WHERE "e"."device" = "o"."device" AND "e"."kind" = "o"."kind" AND "e"."sensor" = "o"."sensor"
                           AND "e"."emailed_at" > now() - interval '1 day')
      ORDER BY "s"."name" NULLS LAST, "d"."name", "o"."started_at"`,
  );

/**
 * When nobody at all was heard since the first device went missing, it is
 * probably the broker. The devices that are still in time can tell.
 */
const wholeFleet = async (db: EntityManager, waiting: Waiting[]) => {
  const offline = waiting.filter(({ kind }) => kind === "offline");
  if (!offline.length) return null;
  const first = Math.min(...offline.map(({ noticedAt }) => +noticedAt));
  const [{ heard, inTime }] = await db.query(
    `SELECT MAX("d"."last_touched") AS "heard",
            (COUNT(*) FILTER (WHERE "d"."last_touched" > now() - ${SILENT_FOR}))::int AS "inTime"
       FROM "device" "d" LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"`,
  );
  if (+heard >= first || offline.length + inTime < SEVERAL) return null;
  if (inTime && Date.now() - first < WAIT_FOR_FLEET) return "wait";
  return offline.length >= SEVERAL ? { since: heard as Date } : null;
};

const sendEmails = async (db: EntityManager, connected: boolean) => {
  const wanted = { ...NORMALLY, ...(await RedisCache.get<typeof NORMALLY>(EMAILS)) };
  const all = await waitingFor(db);
  // So nobody gets a pile of old ones on the day that the switch is turned on.
  const unwanted = all.filter(({ kind }) => !wanted[kind]);
  if (unwanted.length) {
    await db.query(`UPDATE "device_problem" SET "quiet" = true WHERE "id" = ANY($1)`, [
      unwanted.map(({ id }) => id),
    ]);
  }
  const waiting = all.filter(({ kind }) => wanted[kind]);
  if (!waiting.length) return;
  if (Date.now() - Math.min(...waiting.map(({ noticedAt }) => +noticedAt)) < TOGETHER_FOR) return;
  const fleet = await wholeFleet(db, waiting);
  if (fleet === "wait") return;

  await db.query(
    `UPDATE "device_problem"
        SET "emailed_at" = now(),
            "detail" = CASE WHEN $2 AND "kind" = 'offline' THEN "detail" || '{"together": true}' ELSE "detail" END
      WHERE "id" = ANY($1)`,
    [waiting.map(({ id }) => id), !!fleet],
  );
  await tell("email", {
    at: Date.now(),
    problems: waiting.map(({ noticedAt: _noticedAt, ...problem }) => problem),
    together: fleet && { ...fleet, connected },
  });
};

// ---------- every minute
export const checkProblems = async () => {
  await saving(async (db, changed) => {
    const [{ mine }] = await db.query(`SELECT pg_try_advisory_xact_lock($1) AS "mine"`, [LOCK]);
    if (!mine) return;
    const { since, connected } = await listeningNow();
    await checkSilence(db, since, changed);
    await sendEmails(db, connected);
    await addTurns(db, since);
  });
  await endLateOrders();
};

const QUEUE = "device-problems-check";
/** The plan is in Redis under one name, however many copies start. */
export const startProblemCheck = async () => {
  const queue = QueueManager.get.queue(QUEUE);
  QueueManager.get.worker(QUEUE, checkProblems);
  await queue.upsertJobScheduler(
    QUEUE,
    { every: MINUTE },
    { name: QUEUE, opts: { removeOnComplete: true, removeOnFail: 1 } },
  );
};
