import { DataSourceRegistry, type EntityManager } from "@similie/ellipsies";
import { type jQueue, type JobValue, QueueManager } from "@similie/hyphen-command-server-types";
import { FlowDelivery, FlowRun } from "../../models";

/**
 * The work is in the database, so nothing is lost when a copy of Hyphen stops
 * in the middle. Redis only says where to look, and once a minute somebody
 * looks everywhere. What is in one line goes one at a time, in the order it came.
 */

/** Whoever works on something has it for so long. Then another copy takes over. */
const LEASE = 120;
export const db = () => DataSourceRegistry.getInstance().dataSource;

const TABLES = ["flow_run", "flow_delivery"] as const;
export type Table = (typeof TABLES)[number];
const modelOf = (table: Table) => (table === "flow_run" ? FlowRun : FlowDelivery);
/**
 * One device, or "all". `step` only for deliveries: each destination has a line
 * for each device. Messages of a past period have "past:…:" in front.
 */
export type Line = { table: Table; flow: string; line: string; step?: string };
export const PAST = "past:";
/** One message that somebody sent again, through a flow that was changed. */
export const AGAIN = `${PAST}again-`;
/** What is in front of a line of past messages, or nothing. */
export const pastIn = (line: string) => /^past:[^:]+:/.exec(line)?.[0] ?? "";

/** Everybody who asks for the same name waits for the others until the end of their transaction. */
export const alone = (manager: EntityManager, name: string) =>
  manager.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [name]);

/** Takes the next one in a line, or nothing when it is empty or somebody is at it. */
export const claim = <T extends FlowRun | FlowDelivery>(
  { table, flow, line, step }: Line,
  andThen?: (manager: EntityManager, row: T) => Promise<void>,
): Promise<T | undefined> =>
  db().transaction(async (manager) => {
    await alone(manager, [table, flow, line, step].join(" "));
    const mine = `"flow" = $1 AND "line" = $2 AND "finished_at" IS NULL ${step ? `AND "step" = $3` : ""}`;
    const [rows] = await manager.query(
      `UPDATE "${table}" SET "state" = 'working', "tries" = "tries" + 1, "due_at" = now() + interval '${LEASE} seconds'
        WHERE "id" = (SELECT "id" FROM "${table}"
                       WHERE ${mine} AND "state" IN ('waiting', 'working') AND "due_at" <= now()
                         ${table === "flow_run" ? `AND "joined" IS NULL` : ""}
                       ORDER BY "place" LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM "${table}" WHERE ${mine} AND "state" <> 'waiting' AND "due_at" > now())
          AND EXISTS (SELECT 1 FROM "flow" WHERE "id" = $1 AND "enabled")
       RETURNING "id"`,
      step ? [flow, line, step] : [flow, line],
    );
    if (!rows.length) return undefined;
    const row = (await manager.findOneByOrFail<FlowRun | FlowDelivery>(modelOf(table), { id: rows[0].id })) as T;
    await andThen?.(manager, row);
    return row;
  });

/** Changes it, unless somebody else took it over in the meantime. */
export const settle = async (
  manager: Pick<EntityManager, "createQueryBuilder">,
  table: Table,
  { id, tries }: FlowRun | FlowDelivery,
  values: Partial<FlowRun> | Partial<FlowDelivery>,
) => {
  const { affected } = await manager
    .createQueryBuilder()
    .update(modelOf(table))
    .set(values as object)
    .where(`"id" = :id AND "tries" = :tries AND "state" = 'working'`, { id, tries })
    .execute();
  if (!affected) throw new Error("Somebody else took this over");
};

/** Keeps it as long as the work takes. */
export const holding = async <T>(table: Table, { id, tries }: FlowRun | FlowDelivery, work: () => Promise<T>) => {
  const longer = setInterval(() => {
    db()
      .query(
        `UPDATE "${table}" SET "due_at" = now() + interval '${LEASE} seconds' WHERE "id" = $1 AND "tries" = $2 AND "state" = 'working'`,
        [id, tries],
      )
      .catch(() => {});
  }, (LEASE * 1000) / 4);
  try {
    return await work();
  } finally {
    clearInterval(longer);
  }
};

// ---------- telling each other where to look
const NAMES: Record<Table, string> = { flow_run: "flow-runs", flow_delivery: "flow-deliveries" };
const queues = new Map<string, jQueue>();
export const queue = (name: string) =>
  queues.get(name) ?? queues.set(name, QueueManager.get.queue(name)).get(name)!;

export const lookAt = ({ table, ...line }: Line, after = 0) => {
  queue(NAMES[table])
    .add(NAMES[table], line, {
      delay: Math.max(0, after),
      // New messages come first. Without a number it is before all that have one.
      ...(pastIn(line.line) && { priority: 10 }),
      removeOnComplete: true,
      removeOnFail: 100,
    })
    // Whoever looks everywhere finds it.
    .catch((error) => console.error("Could not call for work on a flow:", error.message));
};

/** So many past messages in a row, and then others get a turn. */
const PAST_AT_ONCE = 20;
/** Works off a line as long as there is something in it. */
export const workOn = (table: Table, atOnce: number, work: (line: Line) => Promise<boolean>) =>
  QueueManager.get.worker(
    NAMES[table],
    async (job: JobValue) => {
      const line: Line = { table, ...job.data };
      const past = !!pastIn(line.line);
      for (let done = 1; await work(line); done++) if (past && done >= PAST_AT_ONCE) return lookAt(line);
    },
    QueueManager.get.concurrentOpt(atOnce),
  );

export const lookEverywhere = async () => {
  for (const table of TABLES) {
    // Done, but whoever did it stopped before the very end.
    await db().query(
      `UPDATE "${table}" SET "finished_at" = now()
        WHERE "finished_at" IS NULL AND "state" NOT IN ('waiting', 'working') AND "due_at" <= now()`,
    );
    const step = table === "flow_delivery" ? `, "w"."step"` : "";
    const lines: Omit<Line, "table">[] = await db().query(
      `SELECT DISTINCT "w"."flow", "w"."line" ${step}
         FROM "${table}" "w" JOIN "flow" "f" ON "f"."id" = "w"."flow" AND "f"."enabled"
        WHERE "w"."finished_at" IS NULL AND "w"."due_at" <= now() LIMIT 5000`,
    );
    for (const line of lines) lookAt({ table, ...line });
  }
};

export const historyDays = () => Number(process.env.FLOW_HISTORY_DAYS) || 7;
/** What went well is of no use for long. What didn't, somebody may still want to send. */
export const forgetOld = async () => {
  const days = historyDays();
  // What didn't arrive needs the run it came from, and that one what it collected.
  const needed = {
    flow_delivery: "",
    flow_run: `AND NOT EXISTS (SELECT 1 FROM "flow_delivery" "d" WHERE "d"."run" = "flow_run"."id" AND "d"."state" = 'failed')
               AND NOT EXISTS (SELECT 1 FROM "flow_run" "r" WHERE "r"."id" = "flow_run"."joined" AND "r"."state" = 'failed' AND "r"."created_at" >= now() - make_interval(days => $2))`,
  };
  for (const table of ["flow_delivery", "flow_run"] as const) {
    for (let gone = 1; gone; ) {
      [, gone] = await db().query(
        `DELETE FROM "${table}" WHERE "id" IN (
           SELECT "id" FROM "${table}"
            WHERE "created_at" < now() - make_interval(days => $1)
              AND (("finished_at" IS NOT NULL AND "state" <> 'failed') OR "created_at" < now() - make_interval(days => $2))
              ${needed[table]}
            LIMIT 5000)`,
        [days, Math.max(days, 30)],
      );
    }
  }
};
