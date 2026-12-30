import { type EntityManager, NotFoundError } from "@similie/ellipsies";
import { Connection, Flow, FlowDelivery } from "../../models";
import type { FlowAnswer, FlowDocument, FlowRequest, StoredMessage } from "../../models/types";
import { isId } from "../check";
import { type Content, preview, readText, type Said } from "./connect";
import { sendsIn } from "./document";
import { devicesOf, keep, kept } from "./kept";
import { db } from "./line";
import { byId, some } from "./lost";
import { partsOf } from "./steps";

/**
 * What other systems answered last, for people who want to see it and to try
 * a flow with it. What a flow does with an answer doesn't depend on it.
 */
const KEPT = 20;
const LONGEST = 32 * 1024;

type Kept = Said & Pick<FlowAnswer, "at" | "took" | "tries" | "arrived" | "cut" | "reason"> & {
  delivery: string;
  device?: string | null;
};
const keyOf = (flow: string, step: string) => `flow-answers:${flow}:${step}`;

export const keepAnswer = (
  { id, flow, step, device, tries }: FlowDelivery,
  { since, text, ...said }: Said & Pick<Kept, "arrived" | "reason"> & { since: number },
) => {
  const cut = !!text && text.length > LONGEST;
  const one: Kept = {
    delivery: id as string,
    device,
    tries,
    at: new Date().toISOString(),
    took: Date.now() - since,
    ...said,
    ...(text !== undefined && { text: cut ? text.slice(0, LONGEST) : text }),
    ...(cut && { cut }),
  };
  keep(new Map([[keyOf(flow, step), [one]]]), KEPT);
};
const keptFor = (flow: string, step: string) => kept<Kept>(keyOf(flow, step), KEPT);

/** The last ones of a step, the newest first, with what was sent. */
export const answersOf = async (id: string, step: unknown): Promise<FlowAnswer[]> => {
  if (!isId(id) || !(await Flow.existsBy({ id: id as any }))) throw new NotFoundError("There is no such flow");
  const all = await keptFor(id, String(step ?? ""));
  if (!all.length) return [];
  const [deviceOf, deliveries] = await Promise.all([
    devicesOf(all),
    FlowDelivery.findBy({ id: some(all.map(({ delivery }) => delivery)) }).then(byId),
  ]);
  const connections = byId(await Connection.findBy({ id: some([...deliveries.values()].map(({ connection }) => connection)) }));
  const sentIn = (delivery: FlowDelivery | undefined): FlowRequest | undefined => {
    const connection = delivery && connections.get(delivery.connection);
    try {
      return connection && preview(connection, delivery.action, delivery.content as Content);
    } catch {
      // The connection was changed since then.
      return undefined;
    }
  };
  return all.map(({ delivery, device, ...one }) => {
    const sent = sentIn(deliveries.get(delivery));
    return { id: `${delivery}-${one.tries}`, device: deviceOf(device), ...one, ...(sent && { sent }) };
  });
};

// ---------- as something to go on with
type Found = Kept & { value: unknown };
/** What a connection answered last, in any flow. Without `action`, whatever it was asked to do. */
const lastFrom = async (connection: string, action?: unknown): Promise<Found[]> => {
  const running: { id: string; document: FlowDocument }[] = await db().query(
    `SELECT "f"."id", "v"."document" FROM "flow" "f" JOIN "flow_version" "v" ON "v"."id" = "f"."version"`,
  );
  const steps = running.flatMap(({ id, document }) =>
    sendsIn(document)
      .filter(({ settings }) => settings.connection === connection && (!action || settings.action === action))
      .map((step) => ({ id, step: step.id })),
  );
  const all = (await Promise.all(steps.map(({ id, step }) => keptFor(id, step)))).flat();
  return all
    .filter(({ arrived, text, cut }) => arrived && text && !cut)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((one) => ({ ...one, value: readText(one.text!) }));
};

/** For a trial: preferably what it said about the same device. */
export const lastAnswer = async (
  connection: string,
  action: unknown,
  device?: string,
): Promise<{ value: unknown; at: string } | undefined> => {
  const all = await lastFrom(connection, action);
  return all.find((one) => device && one.device === device) ?? all[0];
};

const MOST_SHOWN = 25;
/** What would come into a flow that starts from the answers of a connection, the newest first. */
export const messagesFrom = async (connection: string, before: Date): Promise<StoredMessage[]> => {
  const all = (await lastFrom(connection)).filter(({ at }) => Date.parse(at) < +before);
  const deviceOf = await devicesOf(all);
  const runs = byId(
    await FlowDelivery.find({ where: { id: some(all.map(({ delivery }) => delivery)) }, select: ["id", "content"] as any }),
  );
  const parts = (value: unknown) => {
    try {
      return partsOf(value);
    } catch {
      return [];
    }
  };
  return all
    .flatMap(({ delivery, device, at, value }) => {
      const from = deviceOf(device);
      if (!from) return [];
      const topic = String((runs.get(delivery)?.content.received as { topic?: string } | undefined)?.topic ?? "");
      return parts(value).map((content, i) => ({ id: `${delivery}-${i}`, device: from, topic, receivedAt: new Date(at), content }));
    })
    .slice(0, MOST_SHOWN);
};

/** The flows that start from what a connection answers. Nobody deletes one until the end of the transaction. */
export const listeningTo = (
  manager: EntityManager,
  connection: string,
): Promise<{ flow: string; version: string }[]> =>
  manager.query(
    `SELECT "f"."id" AS "flow", "v"."id" AS "version" FROM "flow" "f" JOIN "flow_version" "v" ON "v"."id" = "f"."version"
      WHERE "f"."enabled" AND "v"."document"->'start'->'from'->>'kind' = 'connection'
        AND "v"."document"->'start'->'from'->>'id' = $1
        FOR KEY SHARE OF "f"`,
    [connection],
  );
