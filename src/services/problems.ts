import {
  type DataSource,
  DataSourceRegistry,
  type EntityManager,
  In,
  IsNull,
  NotFoundError,
} from "@similie/ellipsies";
import {
  type jQueue,
  QueueManager,
  RedisCache,
  type UUID,
} from "@similie/hyphen-command-server-types";
import { PROBLEMS_SINCE } from "../migrations";
import {
  type Device,
  DeviceProblem,
  DeviceProfile,
  DeviceSensor,
  DeviceSensorSetting,
  Highlight,
} from "../models";
import { SILENT_FOR } from "../models/silent-for";
import type { ProblemDetail } from "../models/types";
import { conflict, isId, refuse } from "./check";
import { addProblems } from "./events";
import {
  batteryIn,
  judge,
  type Memory,
  rulesOf,
  type Said,
  type Sign,
  signalIn,
  type Rules,
  watchedIn,
} from "./problem-signs";
import { parse } from "./readings";
import { valuesIn } from "./replay";

/**
 * What stops a device from doing its job. A problem starts and ends by itself,
 * from the messages of the device or from their absence (see problem-check).
 */

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;

// ---------- telling Command Center
const QUEUE = "device-problems";
let queue: jQueue | undefined;
/** Command Center reads this queue: "changed" for open pages, and "email". */
export const tell = (what: "changed" | "email", data: object) =>
  (queue ??= QueueManager.get.queue(QUEUE)).add(what, data, {
    removeOnComplete: true,
    removeOnFail: 1,
  });

/** Without what is only about the emails. */
export const shown = ({
  id, device, kind, sensor, detail, startedAt, endedAt, takenBy, takenName, takenAt,
}: DeviceProblem) => ({
  id, device, kind, sensor, detail, startedAt, endedAt, takenBy, takenName, takenAt,
});
export type ShownProblem = ReturnType<typeof shown>;

/** Which problems changed. The value is true for one that started or ended. */
export class Changed extends Map<string, boolean> {
  public also = (id: string) => this.set(id, this.get(id) ?? false);
  public turned = (id: string) => this.set(id, true);
}
/** Collects what changed, and tells it once it is saved. */
export const saving = async <T>(work: (db: EntityManager, changed: Changed) => Promise<T>) => {
  const changed = new Changed();
  const result = await database().transaction(async (db) => {
    const done = await work(db, changed);
    await addProblems(db, [...changed].filter(([, turned]) => turned).map(([id]) => id));
    return done;
  });
  const problems = changed.size ? await DeviceProblem.findBy({ id: In([...changed.keys()] as UUID[]) }) : [];
  for (const problem of problems) await tell("changed", shown(problem));
  return result;
};

// ---------- starting and ending
export type Opening = Required<Pick<Sign, "kind" | "detail" | "startedAt">> & {
  device: string;
  sensor?: string;
};

/**
 * Opens problems that aren't open. One that ended less than an hour ago goes
 * on instead. What was there already on the day that Hyphen learned to look
 * is no news, so nobody gets an email about it.
 */
export const start = async (db: EntityManager, openings: Opening[], changed: Changed) => {
  if (!openings.length) return;
  const asked = openings.map(({ device, kind, sensor = "", detail, startedAt }) => ({
    device, kind, sensor, detail, started_at: new Date(startedAt),
  }));
  const started: { id: string }[] = await db.query(
    `WITH "asked" AS (
       SELECT "a".*,
              "d"."created_at" < "m"."done_at"
              AND CASE WHEN "a"."kind" = 'offline' THEN "a"."started_at" < "m"."done_at" - ${SILENT_FOR}
                       ELSE now() < "m"."done_at" + interval '1 day' END AS "quiet"
         FROM jsonb_to_recordset($1::jsonb)
              AS "a"("device" uuid, "kind" varchar, "sensor" varchar, "detail" jsonb, "started_at" timestamptz)
         JOIN "device" "d" ON "d"."id" = "a"."device"
         JOIN "schema_migration" "m" ON "m"."name" = $2
         LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
     ), "again" AS (
       UPDATE "device_problem" "o"
          SET "ended_at" = NULL, "noticed_at" = now(), "quiet" = "asked"."quiet",
              "detail" = "o"."detail" || "asked"."detail"
                         || jsonb_build_object('again', COALESCE(("o"."detail"->>'again')::int, 0) + 1)
         FROM "asked"
        WHERE "o"."id" = (SELECT "l"."id" FROM "device_problem" "l"
                           WHERE "l"."device" = "asked"."device" AND "l"."kind" = "asked"."kind" AND "l"."sensor" = "asked"."sensor"
                             AND "l"."ended_at" > now() - interval '1 hour'
                           ORDER BY "l"."ended_at" DESC LIMIT 1)
       RETURNING "o"."id", "o"."device", "o"."kind", "o"."sensor"
     ), "new" AS (
       INSERT INTO "device_problem" ("device", "kind", "sensor", "detail", "started_at", "noticed_at", "quiet", "created_at", "updated_at")
       SELECT "device", "kind", "sensor", "detail", "started_at", now(), "quiet", now(), now() FROM "asked"
        WHERE ("device", "kind", "sensor") NOT IN (SELECT "device", "kind", "sensor" FROM "again")
       ON CONFLICT DO NOTHING
       RETURNING "id"
     )
     SELECT "id" FROM "again" UNION ALL SELECT "id" FROM "new"`,
    [JSON.stringify(asked), PROBLEMS_SINCE],
  );
  for (const { id } of started) changed.turned(id);
};

const isSame = (a: object, b: object) =>
  Object.entries(b).every(
    ([key, value]) => JSON.stringify(value) === JSON.stringify((a as Record<string, unknown>)[key]),
  );
const bringUpToDate = async (
  db: EntityManager,
  { id, detail }: DeviceProblem,
  news: ProblemDetail,
  changed: Changed,
) => {
  if (isSame(detail, news)) return;
  await db.update(DeviceProblem, { id }, { detail: { ...detail, ...news } as object });
  changed.also(id as string);
};

export const end = async (db: EntityManager, ids: string[], changed: Changed) => {
  if (!ids.length) return;
  const [ended] = await db.query(
    `UPDATE "device_problem" SET "ended_at" = now() WHERE "id" = ANY($1) AND "ended_at" IS NULL RETURNING "id"`,
    [ids],
  );
  for (const { id } of ended) changed.turned(id);
};

// ---------- what a device says
const memoryOf = (device: string) => `problem-watch:${device}`;
const REMEMBER = 30 * 24 * 60 * 60;
export const remembered = async (device: string) =>
  (await RedisCache.get<Memory>(memoryOf(device))) ?? {};

const isAnswerToUpdate = (topic: string) => topic.includes("/Config/OTA/ack/");
const isHeartbeat = (topic: string) => topic.includes("/Post/Heartbeat");
/** A repair isn't how it normally works, and commands have answers of their own. */
const isReading = (topic: string) =>
  !/\/Post\/(Maintain|Function\/|Variable\/|Register)|\/Config\/|\/Get\/Devices/.test(topic);

const saidIn = async (device: Device, topic: string, message: string, rules: Rules): Promise<Said> => {
  const content = parse(Buffer.from(message)) as Record<string, unknown> | null;
  if (!content) return {};
  if (isAnswerToUpdate(topic)) {
    const { status, error, build } = content;
    const worked = status === "complete";
    if (!worked && !/rolled back/i.test(String(error))) return {};
    return { update: { worked, ...(typeof build === "string" && { build }) } };
  }
  // It kept this until it had a connection, so it is about another moment.
  if (content.stale === true) return {};
  const beat = isHeartbeat(topic);
  if (!beat && !isReading(topic)) return {};

  const values = new Map(valuesIn(content));
  const about: Said = {
    battery: batteryIn(values, rules.battery),
    signal: signalIn(values, rules.signal),
  };
  if (beat) {
    const [solar, running] = [values.get("pow.solar_v"), values.get("sys.v")];
    if (typeof solar === "number") about.solar = solar;
    if (typeof running === "string") about.running = running;
    return about;
  }
  const mine = { device: device.id as string };
  const [sensors, settings, highlights] = await Promise.all([
    DeviceSensor.findBy(mine),
    DeviceSensorSetting.findBy(mine),
    Highlight.find({ order: { position: "ASC" } }),
  ]);
  about.watched = watchedIn(values, { profile: device.profile, sensors, settings, highlights });
  return about;
};

/** Two messages of one device can be read at the same time. */
const oneAtATime = (db: EntityManager, device: string) =>
  db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`problems ${device}`]);

const nameOf = async (db: EntityManager, device: string, key: string) => {
  const [found] = await db.query(
    `SELECT COALESCE("own"."nickname", "s"."name") AS "name"
       FROM "device_sensor" "d" JOIN "sensor" "s" ON "s"."id" = "d"."sensor"
       LEFT JOIN "device_sensor_setting" "own" ON "own"."device" = "d"."device" AND "own"."key" = "d"."key"
      WHERE "d"."device" = $1 AND "d"."key" = $2 LIMIT 1`,
    [device, key],
  );
  return found?.name as string | undefined;
};

/** For every message that comes from a device. */
export const deviceSaid = async (device: Device, topic: string, message: string) => {
  const id = device.id as string;
  const profile = device.profile
    ? await DeviceProfile.findOneBy({ id: device.profile as UUID })
    : null;
  const rules = rulesOf(profile?.problems);
  const said = await saidIn(device, topic, message, rules);

  const look = async (db: EntityManager) => {
    const [before, open] = await Promise.all([
      remembered(id),
      db.findBy(DeviceProblem, { device: id, endedAt: IsNull() }),
    ]);
    const { memory, signs, isOver } = judge(before, said, rules, Date.now());
    const find = ({ kind, sensor = "" }: Sign) =>
      open.find((one) => one.kind === kind && one.sensor === sensor);
    return {
      memory,
      learned: JSON.stringify(memory) !== JSON.stringify(before),
      over: open.filter(isOver).map((problem) => problem.id as string),
      signs: signs
        .map((sign) => ({ sign, same: find(sign) }))
        .filter(({ sign, same }) => same || sign.startedAt !== undefined),
    };
  };
  // Most messages of a healthy device change nothing, so they lock nothing.
  const { learned, over, signs } = await look(database().manager);
  if (!learned && !over.length && !signs.length) return;

  await saving(async (db, changed) => {
    await oneAtATime(db, id);
    const { memory, learned, over, signs } = await look(db);
    await end(db, over, changed);
    for (const { sign, same } of signs) {
      const { kind, sensor = "", startedAt, detail } = sign;
      if (sensor && !sensor.startsWith("* ")) detail.name = await nameOf(db, id, sensor);
      if (same) await bringUpToDate(db, same, detail, changed);
      else await start(db, [{ device: id, kind, sensor, detail, startedAt: startedAt! }], changed);
    }
    if (learned) await RedisCache.set(memoryOf(id), memory, REMEMBER);
  });
};

// ---------- what people see and do
export const recentProblems = async (asked: Record<string, unknown>): Promise<ShownProblem[]> => {
  const { device } = asked;
  if (device !== undefined && !isId(device)) return refuse("That isn't an id");
  const list = DeviceProblem.createQueryBuilder("p")
    .where(`(p.endedAt IS NULL OR p.endedAt > now() - interval '1 day')`)
    .orderBy("p.startedAt", "DESC");
  if (device) list.andWhere("p.device = :device", { device });
  return (await list.getMany()).map(shown);
};

const byId = async (id: unknown) => {
  const problem = isId(id) ? await DeviceProblem.findOneBy({ id: id as UUID }) : null;
  if (!problem) throw new NotFoundError("Problem not found");
  return problem;
};
/** Changes an open problem. */
const change = async (id: unknown, where: string, set: string, values: unknown[] = [], ends = false) => {
  const { id: found } = await byId(id);
  const affected = await saving(async (db, changed) => {
    const [rows] = await db.query(
      `UPDATE "device_problem" SET ${set} WHERE "id" = $1 AND "ended_at" IS NULL AND ${where} RETURNING "id"`,
      [found, ...values],
    );
    if (rows.length) changed[ends ? "turned" : "also"](found as string);
    return rows.length as number;
  });
  const now = await byId(id);
  return { affected, now };
};
const over = () => conflict("This problem is already over");

export const takeProblem = async (id: unknown, person: { uid: string; name?: string }) => {
  const { affected, now } = await change(
    id,
    `("taken_by" IS NULL OR "taken_by" = $2)`,
    `"taken_by" = $2, "taken_name" = $3, "taken_at" = COALESCE("taken_at", now())`,
    [person.uid, person.name ?? null],
  );
  if (!affected && now.endedAt) over();
  if (!affected) conflict(`${now.takenName || "Someone"} is already on it`);
  return shown(now);
};
export const releaseProblem = async (id: unknown) => {
  const { affected, now } = await change(
    id,
    "true",
    `"taken_by" = NULL, "taken_name" = NULL, "taken_at" = NULL`,
  );
  if (!affected) over();
  return shown(now);
};
/** The others end by themselves when the device recovers. */
export const closeProblem = async (id: unknown) => {
  if ((await byId(id)).kind !== "rolled_back") refuse("This one closes by itself when the device recovers");
  return shown((await change(id, "true", `"ended_at" = now()`, [], true)).now);
};
