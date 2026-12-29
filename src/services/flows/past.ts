import { randomUUID } from "node:crypto";
import { NotFoundError } from "@similie/ellipsies";
import { Flow, FlowVersion } from "../../models";
import { isId, isObject, onlyKnown, refuse } from "../check";
import { firstSends } from "./document";
import { db, historyDays, lookAt, PAST } from "./line";
import { devicesFor, rightTopic } from "./stored";

/** Sends the messages of a past period through a flow, such as after an outage. */

const MOST = 100_000;
/** What came in just now is on its way into the flow by itself. */
const JUST_NOW = 5000;

type Period = { flow: Flow; version: FlowVersion; from: string; values: unknown[]; had: string; skip: string[] };
/** Stopped before anybody was at it. What was taken off the list was tried before. */
const STOPPED = (row: string) => `"${row}"."state" = 'dropped' AND "${row}"."tries" = 0`;

const timeOf = (value: unknown, what: string) => {
  const time = typeof value === "string" ? new Date(value) : undefined;
  return time && Number.isFinite(+time) ? time : refuse(`${what} isn't a time`);
};

const periodOf = async (id: string, body: unknown): Promise<Period> => {
  const flow = isId(id) ? await Flow.findOneBy({ id: id as any }) : null;
  if (!flow) throw new NotFoundError("There is no such flow");
  if (!flow.version) return refuse("Publish the flow first");
  if (!isObject(body)) return refuse("The period is missing");
  onlyKnown(body, ["from", "to", "everything", "steps"], "A past period");
  const begin = timeOf(body.from, "The start");
  const end = new Date(Math.min(+timeOf(body.to, "The end"), Date.now() - JUST_NOW));
  if (begin >= end) refuse("The start has to be before the end");
  const version = await FlowVersion.findOneByOrFail({ id: flow.version as any });
  const { start } = version.document;
  if (start.from.kind === "connection") {
    refuse("Hyphen doesn't store answers. Send the past messages through the flow that gets them.");
  }
  // What is behind one of these gets its answer, so it can't be chosen by itself.
  const sends = firstSends(version.document);
  const wanted = body.steps ?? sends;
  if (!Array.isArray(wanted) || !wanted.length || !wanted.every((step) => sends.includes(step))) {
    return refuse("Choose where the messages go");
  }
  const devices = await devicesFor(start);
  const topic = rightTopic(start, 6);
  const everything = body.everything === true;
  // Asked for all messages at once: one by one takes seconds.
  const known = `
    LEFT JOIN (SELECT DISTINCT "stored" FROM "flow_run" "r"
                WHERE "flow" = $1 AND "stored" IS NOT NULL AND "created_at" >= $3::timestamptz - interval '1 hour'
                  AND NOT (${STOPPED("r")})) "came" ON "came"."stored" = "s"."id"
    LEFT JOIN (SELECT DISTINCT "r"."stored" FROM "flow_delivery" "d" JOIN "flow_run" "r" ON "r"."id" = "d"."run"
                WHERE "d"."flow" = $1 AND ${STOPPED("d")} AND "d"."step" = ANY($5::text[])
                  AND NOT EXISTS (SELECT 1 FROM "flow_run" "r2" JOIN "flow_delivery" "d2" ON "d2"."run" = "r2"."id"
                                   WHERE "r2"."flow" = $1 AND "r2"."stored" = "r"."stored"
                                     AND "d2"."step" = "d"."step" AND "d2"."state" <> 'dropped')) "cut" ON "cut"."stored" = "s"."id"`;
  // It never came in, somebody stopped it before its turn, or right before it was sent to one of these.
  const missed = `AND ("came"."stored" IS NULL OR "cut"."stored" IS NOT NULL)`;
  return {
    flow,
    version,
    from: `FROM "device_streams" "s" JOIN "device" "d" ON "d"."identity" = "s"."device" ${everything ? "" : known}
            WHERE $1::uuid IS NOT NULL AND $5::text[] IS NOT NULL AND "s"."device" = ANY($2::varchar[])
              AND "s"."created_at" >= $3 AND "s"."created_at" < $4 AND ${topic.sql}
              ${everything ? "" : missed}`,
    values: [id, devices.map(({ identity }) => identity), begin, end, wanted, ...topic.values],
    // Where it arrived already, or is on its way to.
    had: everything ? "" : `UNION SELECT "w"."step" FROM "flow_run" "r" JOIN "flow_delivery" "w" ON "w"."run" = "r"."id"
                        WHERE "r"."flow" = $1 AND "r"."stored" = "s"."id" AND "w"."state" <> 'dropped'`,
    skip: sends.filter((step) => !wanted.includes(step)),
  };
};

type Count = { messages: number; devices: number };
const count = async ({ from, values }: Period): Promise<Count> => {
  const [found] = await db().query(
    `SELECT count(*)::int AS "messages", count(DISTINCT "s"."device")::int AS "devices" ${from}`,
    values,
  );
  return found;
};
/** `days`: before that, nobody knows any more what went through already. */
export const countPast = async (id: string, body: unknown): Promise<Count & { most: number; days: number }> => ({
  ...(await count(await periodOf(id, body))),
  most: MOST,
  days: historyDays(),
});

export const sendPast = async (id: string, body: unknown): Promise<Count & { id: string }> => {
  const period = await periodOf(id, body);
  const { flow, version, from, values, had, skip } = period;
  if (!flow.enabled) refuse("Turn the flow on first");
  const found = await count(period);
  if (!found.messages) refuse("There are no such messages in this period");
  if (found.messages > MOST) refuse(`These are more than ${MOST} messages. Choose a shorter period.`);
  const past = randomUUID();
  const next = values.length + 1;
  // Only where each message is stored. It is read when it is its turn.
  const [lines, messages]: [{ line: string }[], number] = await db().transaction(async (manager) => {
    // Somebody else can press the same button at the same time.
    await manager.query(`SELECT 1 FROM "flow" WHERE "id" = $1 FOR UPDATE`, [id]);
    const rows: { line: string; count: number }[] = await manager.query(
      `WITH "added" AS (
         INSERT INTO "flow_run" ("flow", "version", "line", "device", "topic", "received_at", "stored", "content", "created_at", "updated_at")
         SELECT $1::uuid, $${next}::uuid, $${next + 1}::text || "d"."id", "d"."id", "s"."topic", "s"."created_at", "s"."id",
                (SELECT CASE WHEN count(*) = 0 THEN '{}' ELSE json_build_object('skip', json_agg("step"))::text END
                   FROM (SELECT unnest($${next + 2}::text[]) AS "step" ${had}) "not"), now(), now()
           ${from}
          ORDER BY "s"."created_at"
         RETURNING "line")
       SELECT "line", count(*)::int AS "count" FROM "added" GROUP BY 1`,
      [...values, version.id, `${PAST}${past}:`, skip],
    );
    return [rows, rows.reduce((sum, row) => sum + row.count, 0)];
  });
  for (const { line } of lines) lookAt({ table: "flow_run", flow: id, line });
  return { id: past, messages, devices: lines.length };
};

/** What is under way arrives, and the rest doesn't go any more. */
export const stopPast = async (id: string, past: unknown): Promise<{ stopped: number }> => {
  if (!isId(id) || !isId(past)) return refuse("Say which messages");
  let stopped = 0;
  for (const table of ["flow_run", "flow_delivery"]) {
    const [, count] = await db().query(
      `UPDATE "${table}" SET "state" = 'dropped', "finished_at" = now(), "updated_at" = now()
        WHERE "flow" = $1 AND "line" LIKE $2 AND "finished_at" IS NULL AND "state" = 'waiting'`,
      [id, `${PAST}${past}:%`],
    );
    stopped += count;
  }
  return { stopped };
};
