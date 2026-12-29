import { In, type EntityManager } from "@similie/ellipsies";
import { type JobValue, QueueManager, RedisCache } from "@similie/hyphen-command-server-types";
import {
  Connection,
  Device,
  DeviceProfile,
  DeviceSensor,
  DeviceSensorSetting,
  FlowDelivery,
  FlowRun,
  FlowVersion,
  Highlight,
  Site,
} from "../../models";
import type { FlowDocument, FlowStart } from "../../models/types";
import { isFromUs } from "../commands";
import { mqttTopicMatch } from "../forwarder";
import { isReading } from "../readings";
import { soon } from "../redis-outage";
import { runCode } from "./box";
import { type Content, NotSent, sendThrough } from "./connect";
import { mentioned } from "./document";
import { alone, claim, db, forgetOld, holding, type Line, lookAt, lookEverywhere, queue, settle, workOn } from "./line";
import { meaningOf } from "./meaning";
import { problem } from "./problem";
import { type Around, type Outcome, runFlow, type Tools } from "./run";
import { actionOf, serviceOf } from "./services";
import { MOST_ITEMS } from "./steps";

/** Takes messages into flows, and brings what they send to where it goes. */

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

// ---------- a message comes in
type Listening = { flow: string; version: string; start: FlowStart };

const isFor = ({ from, topics }: FlowStart, device: Device, topic: string, sensors: string[]) => {
  const right = topics.length
    ? topics.some((pattern) => mqttTopicMatch(topic, pattern))
    : // The device says that nobody should act on what it measures now.
      isReading(topic) && !topic.includes("/Post/Maintain");
  if (!right) return false;
  switch (from.kind) {
    case "everything":
      return true;
    case "site":
      return !!device.site && device.site === from.id;
    case "profile":
      return !!device.profile && String(device.profile) === from.id;
    case "device":
      return device.id === from.id;
    case "sensor":
      return sensors.includes(from.id!);
  }
};
const contentOf = (message: string): unknown => {
  try {
    return JSON.parse(message);
  } catch {
    return message;
  }
};

export const takeMessage = async (device: Device, topic: string, message: string) => {
  // The broker also sends us what we sent ourselves.
  if (isFromUs(topic)) return;
  const flows: Listening[] = await db().query(
    `SELECT "f"."id" AS "flow", "v"."id" AS "version", "v"."document"->'start' AS "start"
       FROM "flow" "f" JOIN "flow_version" "v" ON "v"."id" = "f"."version"
      WHERE "f"."enabled"`,
  );
  if (!flows.length) return;
  const sensors = flows.some(({ start }) => start.from.kind === "sensor")
    ? (await DeviceSensor.findBy({ device: device.id as string })).map(({ sensor }) => sensor as string)
    : [];
  for (const { flow, version, start } of flows) {
    if (!isFor(start, device, topic, sensors)) continue;
    const line = device.id as string;
    await FlowRun.create({
      flow,
      version,
      line,
      device: line,
      topic,
      receivedAt: new Date(),
      content: { message: contentOf(message) },
    }).save();
    lookAt({ table: "flow_run", flow, line });
  }
};

// ---------- what a run knows
const deviceAround = async (id: string | null | undefined) => {
  const device = id ? await Device.findOneBy({ id: id as any }) : null;
  if (!device) return null;
  const { identity, name, lat, lng } = device;
  const [site, profile] = await Promise.all([
    device.site ? Site.findOneBy({ id: device.site as any }) : null,
    device.profile ? DeviceProfile.findOneBy({ id: device.profile as any }) : null,
  ]);
  return {
    id,
    identity,
    name,
    lat,
    lng,
    site: site && { id: site.id, name: site.name, timezone: site.timezone },
    profile: profile && { id: profile.id, name: profile.name },
  };
};

/** The highlights of the flow, as this device has them in the message it sent. */
const meaningsIn = async (document: FlowDocument, device: Around["device"], message: unknown) => {
  const ids = mentioned(document).highlights;
  if (!ids.length || !device) return () => [];
  const mine = { device: device.id as string };
  const [highlights, sensors, settings] = await Promise.all([
    Highlight.findBy({ id: In(ids) as any }),
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
  ]);
  const known = {
    profile: (device.profile as { id: string } | null)?.id,
    sensors: sensors.map(({ key, sensor }) => ({ key, sensor: sensor as string })),
    settings,
  };
  const all = new Map(highlights.map((one) => [one.id as string, meaningOf(one, known, message)]));
  return (id: string) => all.get(id) ?? [];
};

const memoryKey = (flow: string, device: string | null | undefined, name: string) =>
  `flow-memory:${flow}:${device ?? "all"}:${name}`;
const REMEMBERED_FOR = 90 * 24 * 60 * 60;

// ---------- sending and asking
const TRIES = 5;
/** Asking holds up the message, so it doesn't go on for hours. */
const MOST_ASKS = 3;
const PAUSES = [10, 60, 5 * 60, 30 * 60, 2 * 60 * 60, 6 * 60 * 60, 12 * 60 * 60];
const pauseAfter = (tries: number, asked = 0) => Math.max(PAUSES[Math.min(tries, PAUSES.length) - 1], asked);

/** So many a second for all copies of Hyphen together, if the service has a limit. */
const waitForTurn = async (connection: Connection, action: string) => {
  const most = actionOf(serviceOf(connection.service), action)?.limits?.perSecond;
  if (!most) return;
  const redis = await queue("flow-deliveries").client;
  for (;;) {
    const now = Date.now();
    const key = `flow-turn:${connection.id}:${action}:${Math.floor(now / SECOND)}`;
    const turn = await soon(redis.incr(key));
    if (turn === 1) await redis.expire(key, 10);
    if (turn <= most) return;
    await new Promise((resolve) => setTimeout(resolve, SECOND - (now % SECOND) + Math.random() * 50));
  }
};

const triesOf = (connection: Connection, action: string) =>
  actionOf(serviceOf(connection.service), action)?.limits?.tries ?? TRIES;

const toolsFor = (
  { flow, device }: { flow: string; device?: string | null },
  connections: Connection[],
  meaning: Tools["meaning"],
): Tools => {
  const connectionOf = (id: string) => connections.find((one) => one.id === id);
  return {
    now: Date.now(),
    meaning,
    code: runCode,
    recall: (name) => soon(RedisCache.get(memoryKey(flow, device, name))),
    service: (id) => connectionOf(id)?.service,
    ask: async (id, action, content, asked) => {
      const connection = connectionOf(id)!;
      try {
        await waitForTurn(connection, action);
        return { answer: await sendThrough(connection, action, content) };
      } catch (error) {
        if (!(error instanceof NotSent)) throw error;
        const more = error.again && asked + 1 < Math.min(MOST_ASKS, triesOf(connection, action));
        return { reason: error.message, again: more ? pauseAfter(asked + 1, error.after) : undefined };
      }
    },
  };
};

// ---------- one step of the way
const stepLock = ({ flow, line }: { flow: string; line: string }, step: string) =>
  ["flow step", flow, step, line].join(" ");
const collectsAt = ({ steps }: FlowDocument, id: string | null | undefined) =>
  steps.find((step) => step.id === id && step.kind === "collect");

/** The others that wait in the same step to be taken along. */
const takeAlong = async (manager: EntityManager, run: FlowRun) => {
  if (!run.step || run.tries > 1) return;
  const { document } = await manager.findOneByOrFail(FlowVersion, { id: run.version as any });
  const collect = collectsAt(document, run.step);
  if (!collect) return;
  await alone(manager, stepLock(run, run.step));
  await manager.query(
    `UPDATE "flow_run" SET "joined" = $1 WHERE "id" IN (
       SELECT "id" FROM "flow_run"
        WHERE "flow" = $2 AND "version" = $3 AND "step" = $4 AND "line" = $5
          AND "state" = 'waiting' AND "finished_at" IS NULL AND "joined" IS NULL
        ORDER BY "place" LIMIT $6)`,
    [run.id, run.flow, run.version, run.step, run.line, Number(collect.settings.count ?? MOST_ITEMS) - 1],
  );
};

/** Puts away what has to wait. Gives back when somebody has to look at it. */
const park = async (
  manager: EntityManager,
  run: FlowRun,
  from: Pick<FlowRun, "device" | "topic" | "receivedAt" | "origin">,
  { step, item, how, asked }: Outcome["parked"][number],
  problems: Outcome["problems"],
) => {
  const line = ("line" in how && how.line === "flow" ? undefined : from.device) ?? "all";
  const { flow, version } = run;
  const [{ now, last, count, first }] = await manager.query(
    `SELECT now() AS "now", "last"."at" AS "last", "open".*
       FROM (SELECT count(*)::int AS "count", min("due_at") AS "first" FROM "flow_run"
              WHERE "flow" = $1 AND "step" = $2 AND "line" = $3 AND "version" = $4
                AND "finished_at" IS NULL AND "state" = 'waiting' AND "joined" IS NULL) "open"
       -- What is under way or gone went by at its time, or now at the latest.
       LEFT JOIN (SELECT CASE WHEN "state" = 'waiting' THEN "due_at" ELSE LEAST("due_at", now()) END AS "at" FROM "flow_run"
                   WHERE "flow" = $1 AND "step" = $2 AND "line" = $3
                   ORDER BY "place" DESC LIMIT 1) "last" ON TRUE`,
    [flow, step, line, version],
  );
  const later = how.seconds * SECOND;
  let due = +now + later;
  if (how.kind === "pace") {
    due = Math.max(+now, last ? +last + later : 0);
    if (due > +now && how.others === "drop") return undefined;
    if (due > +now + DAY) return void problems.push(problem("behind", {}, step));
  }
  if (how.kind === "collect") {
    const full = count + 1 >= (how.count ?? MOST_ITEMS);
    due = full ? +now : Math.min(first ? +first : Infinity, due);
    if (full) {
      await manager.query(
        `UPDATE "flow_run" SET "due_at" = now()
          WHERE "flow" = $1 AND "step" = $2 AND "line" = $3 AND "version" = $4 AND "state" = 'waiting' AND "joined" IS NULL`,
        [flow, step, line, version],
      );
    }
  }
  const content = { message: item.message, found: item.found, ...(asked && { asked }) };
  await manager.save(FlowRun.create({ ...from, flow, version, line, step, content, dueAt: new Date(due) }));
  return { line, after: due - +now };
};

/** `dueAt` was until when somebody had it. Now it says when it went by. */
const finished = () => ({ finishedAt: new Date(), dueAt: new Date() });

const workOnRun = async (run: FlowRun) => {
  const version = await FlowVersion.findOneByOrFail({ id: run.version as any });
  const { document } = version;
  const collect = collectsAt(document, run.step);
  const others = collect ? await FlowRun.findBy({ joined: run.id as string }) : [];
  // Collected from several messages, so it isn't about one of them any more.
  const from = collect
    ? { device: collect.settings.per === "flow" ? null : run.device, topic: null, receivedAt: null, origin: null }
    : { device: run.device, topic: run.topic, receivedAt: run.receivedAt, origin: run.step ? run.origin : (run.id as string) };
  const cameAt = ({ receivedAt }: FlowRun) => receivedAt?.getTime() ?? 0;
  const inOrder = [run, ...others].sort((a, b) => cameAt(a) - cameAt(b) || Number(a.place) - Number(b.place));
  const item = collect
    ? { message: inOrder.map(({ content }) => content.message), found: {} }
    : { message: run.content.message, found: run.content.found ?? {} };

  const device = await deviceAround(from.device);
  const received = from.topic
    ? { topic: from.topic, at: from.receivedAt?.toISOString(), maintenance: from.topic.includes("/Post/Maintain") }
    : null;
  const origin = !from.origin ? undefined : from.origin === run.id ? run : await FlowRun.findOneBy({ id: from.origin as any });
  const ids = mentioned(document).connections;
  const connections = ids.length ? await Connection.findBy({ id: In(ids) as any }) : [];
  const meaning = await meaningsIn(document, device, origin?.content.message);
  const tools = toolsFor({ flow: run.flow, device: from.device }, connections, meaning);
  const step = document.steps.find(({ id }) => id === run.step);
  const outcome = await runFlow(document, item, { device, received }, tools, {
    step: run.step ?? undefined,
    past: step ? step.kind !== "ask" : undefined,
    asked: run.content.asked,
  });

  const next: Parameters<typeof lookAt>[] = [];
  const line = from.device ?? "all";
  await db().transaction(async (manager) => {
    const parked = outcome.parked.map((one) => ({
      one,
      lock: stepLock({ flow: run.flow, line: "line" in one.how && one.how.line === "flow" ? "all" : line }, one.step),
    }));
    // Always in the same order, so that two never wait for each other.
    for (const lock of [...new Set(parked.map((one) => one.lock))].sort()) await alone(manager, lock);
    for (const { one } of parked) {
      const put = await park(manager, run, from, one, outcome.problems);
      if (put) next.push([{ table: "flow_run", flow: run.flow, line: put.line }, put.after]);
    }
    for (const { step: id, connection, action, content } of outcome.sends) {
      await manager.save(
        FlowDelivery.create({ flow: run.flow, run: run.id as string, step: id, line, device: from.device, connection, action, content }),
      );
      next.push([{ table: "flow_delivery", flow: run.flow, line, step: id }]);
    }
    if (others.length) {
      await manager.update(FlowRun, { joined: run.id }, { state: "done", finishedAt: new Date() });
    }
    const { wires, problems } = outcome;
    await settle(manager, "flow_run", run, {
      state: problems.some(({ warning }) => !warning) ? "failed" : "done",
      wires,
      problems,
      // The next one in the line has to know what this one remembers.
      ...(outcome.memory.size ? {} : finished()),
    });
  });
  if (outcome.memory.size) {
    // After the rest is safe. The other way around, a message could count as
    // seen before without having been sent.
    for (const [name, value] of outcome.memory) {
      await soon(RedisCache.set(memoryKey(run.flow, from.device, name), value, REMEMBERED_FOR));
    }
    await FlowRun.update({ id: run.id }, finished());
  }
  for (const [where, after] of next) lookAt(where, after);
};

/** Something outside of the flow went wrong, such as the database. */
const tryRunLater = async (run: FlowRun, error: Error) => {
  console.error(`A flow could not go on (try ${run.tries}):`, error.message);
  const over = run.tries >= TRIES;
  const pause = pauseAfter(run.tries);
  await settle(db().manager, "flow_run", run, {
    state: over ? "failed" : "waiting",
    dueAt: new Date(Date.now() + pause * SECOND),
    ...(over && {
      finishedAt: new Date(),
      problems: [problem("failed", { reason: error.message }, run.step ?? undefined)],
    }),
  });
  if (!over) return lookAt({ table: "flow_run", flow: run.flow, line: run.line }, pause * SECOND);
  await FlowRun.update({ joined: run.id as string }, { state: "failed", finishedAt: new Date() });
};

/** Otherwise something that breaks Hyphen would do it again and again. */
const STOPPED = "Hyphen stopped each time it was at this";

const nextRun = async (line: Line) => {
  const run = await claim<FlowRun>(line, takeAlong);
  if (!run) return false;
  try {
    if (run.tries > TRIES) throw new Error(STOPPED);
    await holding("flow_run", run, () => workOnRun(run));
  } catch (error) {
    await tryRunLater(run, error as Error).catch(() => {});
  }
  return true;
};

const nextDelivery = async (line: Line) => {
  const delivery = await claim<FlowDelivery>(line);
  if (!delivery) return false;
  const { tries, action, content } = delivery;
  const connection = await Connection.findOneBy({ id: delivery.connection as any });
  const done = (values: Partial<FlowDelivery>) => settle(db().manager, "flow_delivery", delivery, values);
  try {
    if (!connection) throw new NotSent(problem("gone").text, false);
    if (tries > triesOf(connection, action)) throw new NotSent(STOPPED, false);
    await holding("flow_delivery", delivery, async () => {
      await waitForTurn(connection, action);
      await sendThrough(connection, action, content as Content);
    });
    await done({ state: "delivered", problem: null, finishedAt: new Date() });
  } catch (error) {
    const { message, again = true, after } = error as NotSent;
    if (again && tries < (connection ? triesOf(connection, action) : 1)) {
      const pause = pauseAfter(tries, after) * SECOND;
      await done({ state: "waiting", problem: message, dueAt: new Date(Date.now() + pause) }).catch(() => {});
      lookAt(line, pause);
    } else {
      await done({ state: "failed", problem: message, finishedAt: new Date() }).catch(() => {});
    }
  }
  return true;
};

/** Somebody saw that it didn't arrive, and wants it sent once more. */
export const sendAgain = async (id: string) => {
  const { affected } = await db()
    .createQueryBuilder()
    .update(FlowDelivery)
    .set({ state: "waiting", tries: 0, dueAt: () => "now()", finishedAt: null })
    .where(`"id" = :id AND "state" = 'failed'`, { id })
    .execute();
  if (!affected) return undefined;
  const { flow, line, step } = await FlowDelivery.findOneByOrFail({ id: id as any });
  lookAt({ table: "flow_delivery", flow, line, step });
  return FlowDelivery.findOneByOrFail({ id: id as any });
};

// ---------- starting
const EVERYWHERE = "flow-everywhere";
const OLD = "flow-old";

export const startFlows = async () => {
  workOn("flow_run", 10, nextRun);
  workOn("flow_delivery", 20, nextDelivery);
  QueueManager.get.worker(EVERYWHERE, (job: JobValue) => (job.name === OLD ? forgetOld() : lookEverywhere()));
  const opts = { removeOnComplete: true, removeOnFail: 1 };
  await queue(EVERYWHERE).upsertJobScheduler(EVERYWHERE, { every: 60 * SECOND }, { name: EVERYWHERE, opts });
  await queue(EVERYWHERE).upsertJobScheduler(OLD, { every: 60 * 60 * SECOND }, { name: OLD, opts });
};
