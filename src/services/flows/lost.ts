import { In } from "@similie/ellipsies";
import { Device, Flow, FlowDelivery, FlowRun, FlowVersion } from "../../models";
import type { FlowLost } from "../../models/types";
import { isId, refuse } from "../check";
import { db } from "./line";
import { problem } from "./problem";

/** The list of what didn't arrive, and of what stopped at a step. */

const PAGE = 50;

export const byId = <T extends { id?: unknown }>(all: T[]) => new Map(all.map((one) => [one.id as string, one]));
export const some = (ids: (string | null | undefined)[]) => In([...new Set(ids.filter(isId))]) as any;

type Asked = { flow?: string; step?: string; before?: string };
export const lostOnes = async ({ flow, step, before }: Asked): Promise<{ lost: FlowLost[]; more: boolean }> => {
  if (flow !== undefined && !isId(flow)) refuse("That isn't an id");
  // The last one of the page before: several can have the same time.
  const [time, last] = before?.split(",") ?? [];
  if (before !== undefined && !(Number.isFinite(Date.parse(time)) && isId(last))) refuse("That isn't a place in the list");
  const found: { kind: FlowLost["kind"]; id: string }[] = await db().query(
    `SELECT * FROM (
       SELECT 'delivery' AS "kind", "id", "finished_at" FROM "flow_delivery"
        WHERE "state" = 'failed' AND ($1::uuid IS NULL OR "flow" = $1) AND ($2::text IS NULL OR "step" = $2)
       UNION ALL
       SELECT 'run', "id", "finished_at" FROM "flow_run"
        WHERE "state" = 'failed' AND "joined" IS NULL AND ($1::uuid IS NULL OR "flow" = $1)
          AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements("problems") "p"
                                            WHERE "p"->>'step' = $2 AND "p"->>'warning' IS NULL))) "all"
      WHERE $3::timestamptz IS NULL OR ("finished_at", "id") < ($3, $4::uuid)
      ORDER BY "finished_at" DESC, "id" DESC LIMIT ${PAGE + 1}`,
    [flow ?? null, step ?? null, time ?? null, last ?? null],
  );
  const page = found.slice(0, PAGE);
  const idsOf = (wanted: FlowLost["kind"]) => some(page.filter(({ kind }) => kind === wanted).map(({ id }) => id));
  const [deliveries, stopped] = await Promise.all([
    FlowDelivery.findBy({ id: idsOf("delivery") }),
    FlowRun.findBy({ id: idsOf("run") }),
  ]);
  const both = [...deliveries, ...stopped];
  const [flows, devices, itsRuns] = await Promise.all([
    Flow.findBy({ id: some(both.map((one) => one.flow)) }).then(byId),
    Device.findBy({ id: some(both.map(({ device }) => device)) }).then(byId),
    FlowRun.findBy({ id: some(deliveries.map(({ run }) => run)) }).then(byId),
  ]);
  const versions = await FlowVersion.findBy({
    id: some([...stopped, ...itsRuns.values()].map(({ version }) => version)),
  }).then(byId);
  const [delivery, run] = [byId(deliveries), byId(stopped)];
  const lost = page.flatMap(({ kind, id }): FlowLost[] => {
    const one = kind === "delivery" ? delivery.get(id) : run.get(id);
    const its = one && flows.get(one.flow);
    if (!one || !its) return [];
    const from = kind === "delivery" ? itsRuns.get((one as FlowDelivery).run) : (one as FlowRun);
    const why =
      kind === "delivery"
        ? problem("failed", { reason: (one as FlowDelivery).problem ?? "" }, (one as FlowDelivery).step)
        : ((one as FlowRun).problems.find(({ warning }) => !warning) ?? problem("failed", { reason: "" }));
    const drawn = from && versions.get(from.version)?.document.steps.find((other) => other.id === why.step);
    // Collected messages are about no single one, and maybe about several devices.
    const waited = kind === "run" && versions.get(from!.version)?.document.steps.find((other) => other.id === from!.step);
    const several = kind === "run" ? !!waited && waited.kind === "collect" : !(one as FlowDelivery).content.received;
    const device = waited && several && waited.settings.per === "flow" ? undefined : devices.get(one.device ?? "");
    return [
      {
        kind,
        id,
        flow: { id: one.flow, name: its.name, enabled: its.enabled },
        step: drawn ? { id: drawn.id, kind: drawn.kind, title: drawn.title } : null,
        ...(kind === "delivery" && { connection: (one as FlowDelivery).connection }),
        device: device ? { id: device.id as string, name: device.name ?? null, identity: device.identity } : null,
        topic: (!several && from?.topic) || null,
        receivedAt: (!several && from?.receivedAt) || null,
        at: one.finishedAt!,
        tries: one.tries,
        problem: why,
      },
    ];
  });
  return { lost, more: found.length > PAGE };
};
