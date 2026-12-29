import { NotFoundError } from "@similie/ellipsies";
import { Flow } from "../../models";
import type { FlowLive, FlowLiveStep, FlowProblem, FlowSummary } from "../../models/types";
import { refuse } from "../check";
import { AGAIN, db, historyDays, PAST } from "./line";
import { problem } from "./problem";

/** What goes through the flows, counted where it is written down anyway. */

/** Something can be under way for so long before it is counted. */
const UNDER_WAY = "interval '2 days'";
/** One that is sent again came in before. */
const NEW = `"line" NOT LIKE '${AGAIN}%'`;
/** A past message comes in when it is its turn, and not when somebody stopped it before that. */
const CAME = `${NEW} AND ("line" NOT LIKE '${PAST}%' OR "tries" > 0)`;
const reasonOf = (reason: string | null, step: string) => problem("failed", { reason: reason ?? "" }, step);

export const liveOf = async (id: string, asked: unknown): Promise<FlowLive> => {
  const hours = Number(asked ?? 24);
  if (!(hours >= 1 && hours <= historyDays() * 24)) refuse(`Choose 1 to ${historyDays() * 24} hours`);
  if (!(await Flow.existsBy({ id: id as any }))) throw new NotFoundError("There is no such flow");
  const since = "now() - make_interval(hours => $2)";
  const ask = <T>(text: string, values: unknown[] = [id]): Promise<T[]> => db().query(text, values);
  const [wires, [{ came }], sent, open, lost, stopped, held, past] = await Promise.all([
    ask<{ wire: string; count: number }>(
      `SELECT "w"."key" AS "wire", sum("w"."value"::int)::int AS "count"
         FROM "flow_run" "r", jsonb_each_text("r"."wires") "w"
        WHERE "r"."flow" = $1 AND "r"."finished_at" >= ${since} AND "r"."created_at" >= ${since} - ${UNDER_WAY}
        GROUP BY 1`,
      [id, hours],
    ),
    ask<{ came: number }>(
      `SELECT count(*)::int AS "came" FROM "flow_run" WHERE "flow" = $1 AND "step" IS NULL AND "created_at" >= ${since} AND ${CAME}`,
      [id, hours],
    ),
    ask<{ step: string; count: number }>(
      `SELECT "step", count(*)::int AS "count" FROM "flow_delivery"
        WHERE "flow" = $1 AND "state" = 'delivered' AND "finished_at" >= ${since} AND "created_at" >= ${since} - ${UNDER_WAY}
        GROUP BY 1`,
      [id, hours],
    ),
    ask<{ step: string; count: number; problem: string | null }>(
      `SELECT "step", count(*)::int AS "count", (array_agg("problem" ORDER BY "updated_at" DESC))[1] AS "problem"
         FROM "flow_delivery" WHERE "flow" = $1 AND "finished_at" IS NULL AND "problem" IS NOT NULL GROUP BY 1`,
    ),
    ask<{ step: string; count: number; problem: string | null }>(
      `SELECT "step", count(*)::int AS "count", (array_agg("problem" ORDER BY "finished_at" DESC))[1] AS "problem"
         FROM "flow_delivery" WHERE "flow" = $1 AND "state" = 'failed' GROUP BY 1`,
    ),
    ask<{ step: string; count: number; problem: FlowProblem }>(
      `SELECT "p"->>'step' AS "step", count(DISTINCT "r"."id")::int AS "count",
              (array_agg("p" ORDER BY "r"."finished_at" DESC))[1] AS "problem"
         FROM "flow_run" "r", jsonb_array_elements("r"."problems") "p"
        WHERE "r"."flow" = $1 AND "r"."state" = 'failed' AND "r"."joined" IS NULL AND "p"->>'warning' IS NULL
        GROUP BY 1`,
    ),
    ask<{ step: string; count: number }>(
      `SELECT "step", count(*)::int AS "count" FROM "flow_run"
        WHERE "flow" = $1 AND "finished_at" IS NULL AND "state" = 'waiting' AND "step" IS NOT NULL AND "joined" IS NULL
        GROUP BY 1`,
    ),
    pastOf(id),
  ]);
  const steps: Record<string, FlowLiveStep> = {};
  const at = (step: string | null) => (steps[step ?? ""] ??= { sent: 0, failed: 0, trying: 0, held: 0 });
  for (const { step, count } of sent) at(step).sent = count;
  for (const { step, count } of held) at(step).held = count;
  for (const { step, count, problem: reason } of open) Object.assign(at(step), { trying: count, problem: reasonOf(reason, step) });
  for (const { step, count, problem: reason } of lost) Object.assign(at(step), { failed: count, problem: reasonOf(reason, step) });
  for (const { step, count, problem: why } of stopped) {
    const one = at(step);
    one.failed += count;
    one.problem ??= why;
  }
  return { hours, came, steps, past, wires: Object.fromEntries(wires.map(({ wire, count }) => [wire, count])) };
};

/** Past messages that somebody sent today, or that are still on their way. */
const pastOf = (id: string): Promise<FlowLive["past"]> =>
  db().query(
    `SELECT "all"."id", min("all"."created_at") AS "startedAt",
            count(*) FILTER (WHERE "all"."first")::int AS "total",
            count(*) FILTER (WHERE "all"."open")::int AS "open",
            count(DISTINCT "all"."message") FILTER (WHERE "all"."stopped")::int AS "stopped"
       FROM (SELECT split_part("line", ':', 2) AS "id", "id" AS "message", "created_at", "step" IS NULL AS "first",
                    "finished_at" IS NULL AS "open", "state" = 'dropped' AND "tries" = 0 AS "stopped"
               FROM "flow_run"
              WHERE "flow" = $1 AND "line" LIKE '${PAST}%' AND ${NEW} AND ("created_at" >= now() - interval '1 day' OR "finished_at" IS NULL)
             UNION ALL
             SELECT split_part("line", ':', 2), "run", "created_at", FALSE,
                    "finished_at" IS NULL, "state" = 'dropped' AND "tries" = 0
               FROM "flow_delivery"
              WHERE "flow" = $1 AND "line" LIKE '${PAST}%' AND ${NEW}
                AND ("finished_at" IS NULL OR ("state" = 'dropped' AND "created_at" >= now() - interval '1 day'))) "all"
      GROUP BY 1 ORDER BY 2 DESC`,
    [id],
  );

/** For each flow, by its id. */
export const allLive = async (): Promise<Record<string, FlowSummary>> => {
  const rows: (FlowSummary & { id: string })[] = await db().query(
    `SELECT "f"."id",
            (SELECT count(*)::int FROM "flow_run" "r"
              WHERE "r"."flow" = "f"."id" AND "r"."step" IS NULL AND "r"."created_at" >= now() - interval '1 day' AND ${CAME}) AS "came",
            (SELECT count(*)::int FROM "flow_delivery" "d"
              WHERE "d"."flow" = "f"."id" AND "d"."state" = 'delivered' AND "d"."finished_at" >= now() - interval '1 day'
                AND "d"."created_at" >= now() - interval '1 day' - ${UNDER_WAY}) AS "sent",
            (SELECT count(*)::int FROM "flow_delivery" "d" WHERE "d"."flow" = "f"."id" AND "d"."state" = 'failed')
              + (SELECT count(*)::int FROM "flow_run" "r"
                  WHERE "r"."flow" = "f"."id" AND "r"."state" = 'failed' AND "r"."joined" IS NULL) AS "failed",
            (SELECT count(*)::int FROM "flow_delivery" "d"
              WHERE "d"."flow" = "f"."id" AND "d"."finished_at" IS NULL AND "d"."problem" IS NOT NULL) AS "trying"
       FROM "flow" "f"`,
  );
  return Object.fromEntries(rows.map(({ id, ...counts }) => [id, counts]));
};
