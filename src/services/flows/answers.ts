import { type EntityManager, NotFoundError } from "@similie/ellipsies";
import { Connection, Device, Flow, FlowDelivery } from "../../models";
import type { FlowAnswer, FlowDocument, FlowRequest, StoredMessage } from "../../models/types";
import { isId } from "../check";
import { soon } from "../redis-outage";
import { type Content, preview, readText, type Said } from "./connect";
import { sendsIn } from "./document";
import { db, queue } from "./line";
import { byId, some } from "./lost";
import { partsOf } from "./steps";

/**
 * What other systems answered last, for people who want to see it and to try
 * a flow with it. It is only in Redis, a few for each step, and gone after a
 * day. What a flow does with an answer doesn't depend on it.
 */
const KEPT = 20;
const KEPT_FOR = 24 * 60 * 60;
const LONGEST = 32 * 1024;

type Kept = Said & Pick<FlowAnswer, "at" | "took" | "tries" | "arrived" | "cut" | "reason"> & {
  delivery: string;
  device?: string | null;
};
const keyOf = (flow: string, step: string) => `flow-answers:${flow}:${step}`;
const redis = () => queue("flow-deliveries").client;

/** Nobody waits for this, and nothing goes wrong without it. */
export const keepAnswer = (
  { id, flow, step, device, tries }: FlowDelivery,
  { since, text, ...said }: Said & Pick<Kept, "arrived" | "reason"> & { since: number },
) => {
  const cut = !!text && text.length > LONGEST;
  const kept: Kept = {
    delivery: id as string,
    device,
    tries,
    at: new Date().toISOString(),
    took: Date.now() - since,
    ...said,
    ...(text !== undefined && { text: cut ? text.slice(0, LONGEST) : text }),
    ...(cut && { cut }),
  };
  const key = keyOf(flow, step);
  redis()
    .then((client) =>
      client.multi().lpush(key, JSON.stringify(kept)).ltrim(key, 0, KEPT - 1).expire(key, KEPT_FOR).exec(),
    )
    .catch((error) => console.error("Could not keep an answer:", error.message));
};

const keptFor = async (flow: string, step: string): Promise<Kept[]> => {
  const all: string[] = await soon(redis().then((client) => client.lrange(keyOf(flow, step), 0, KEPT - 1)));
  const oldest = Date.now() - KEPT_FOR * 1000;
  return all.map((one) => JSON.parse(one) as Kept).filter(({ at }) => Date.parse(at) >= oldest);
};
const about = ({ id, name, identity }: Device): StoredMessage["device"] => ({ id: id as string, name: name ?? null, identity });
const devicesOf = async (all: Kept[]) => byId(await Device.findBy({ id: some(all.map(({ device }) => device)) }));

/** The last ones of a step, the newest first, with what was sent. */
export const answersOf = async (id: string, step: unknown): Promise<FlowAnswer[]> => {
  if (!isId(id) || !(await Flow.existsBy({ id: id as any }))) throw new NotFoundError("There is no such flow");
  const kept = await keptFor(id, String(step ?? ""));
  if (!kept.length) return [];
  const [devices, deliveries] = await Promise.all([
    devicesOf(kept),
    FlowDelivery.findBy({ id: some(kept.map(({ delivery }) => delivery)) }).then(byId),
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
  return kept.map(({ delivery, device, ...one }) => {
    const [from, sent] = [devices.get(device ?? ""), sentIn(deliveries.get(delivery))];
    return { id: `${delivery}-${one.tries}`, device: from ? about(from) : null, ...one, ...(sent && { sent }) };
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
  const devices = await devicesOf(all);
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
      const from = devices.get(device ?? "");
      if (!from) return [];
      const topic = String((runs.get(delivery)?.content.received as { topic?: string } | undefined)?.topic ?? "");
      return parts(value).map((content, i) => ({ id: `${delivery}-${i}`, device: about(from), topic, receivedAt: new Date(at), content }));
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
