import { In, type EntityManager } from "@similie/ellipsies";
import { type JobValue, QueueManager, RedisCache } from "@similie/hyphen-command-server-types";
import {
  Connection,
  type Device,
  FlowDelivery,
  FlowRun,
  FlowVersion,
} from "../../models";
import type { FlowDocument, FlowStart } from "../../models/types";
import { isFromUs } from "../commands";
import { forgetEvents, forgetListeners } from "../events";
import { soon } from "../redis-outage";
import { runCode } from "./box";
import { keepAnswer, listeningTo } from "./answers";
import { type Content, NotSent, sendThrough } from "./connect";
import { leadsOn, mentioned } from "./document";
import { deviceAround, meaningsIn, receivedAround } from "./known";
import { keepLog } from "./log";
import { forgetCalls } from "../agents/record";
import { alone, claim, db, forgetOld, holding, type Line, lookAt, lookEverywhere, pastIn, queue, settle, workOn } from "./line";
import { problem, Stop } from "./problem";
import { type Outcome, runFlow, type Stuck, type Tools } from "./run";
import { actionOf, serviceOf } from "./services";
import { behindSending, MOST_ITEMS, partsOf } from "./steps";
import { contentOf, isFor, sensorsOf, storedContent } from "./stored";
import { loadTemplates } from "./templates";

/** Takes messages into flows, and brings what they send to where it goes. */

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

// ---------- a message comes in
type Listening = { flow: string; version: string; start: FlowStart };

/** `stored` is where the message is kept. */
export const takeMessage = async (device: Device, topic: string, message: string, stored?: string) => {
  // The broker also sends us what we sent ourselves.
  if (isFromUs(topic)) return;
  const flows: Listening[] = await db().query(
    `SELECT "f"."id" AS "flow", "v"."id" AS "version", "v"."document"->'start' AS "start"
       FROM "flow" "f" JOIN "flow_version" "v" ON "v"."id" = "f"."version"
      WHERE "f"."enabled"`,
  );
  if (!flows.length) return;
  const sensors = flows.some(({ start }) => start.from.kind === "sensor")
    ? await sensorsOf(device)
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
      stored,
      content: { message: contentOf(message) },
    }).save();
    lookAt({ table: "flow_run", flow, line });
  }
};

// ---------- what a flow remembers
/** Past messages have their own, or a new message would be compared with an old one. */
const memoryKey = (flow: string, line: string, name: string) => `flow-memory:${flow}:${line}:${name}`;
const REMEMBERED_FOR = 90 * 24 * 60 * 60;
const PAST_REMEMBERED_FOR = 7 * 24 * 60 * 60;

// ---------- sending and asking
const TRIES = 5;
/** Asking holds up the message, so it doesn't go on for hours. */
const MOST_ASKS = 3;
const PAUSES = [10, 60, 5 * 60, 30 * 60, 2 * 60 * 60, 6 * 60 * 60, 12 * 60 * 60];
const pauseAfter = (tries: number, asked = 0) => Math.max(PAUSES[Math.min(tries, PAUSES.length) - 1], asked);

/** So many a second for all copies of Hyphen together, if the service has a limit. */
export const waitForTurn = async (connection: Connection, action: string) => {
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
  { flow, line }: { flow: string; line: string },
  connections: Connection[],
  meaning: Tools["meaning"],
): Tools => {
  const connectionOf = (id: string) => connections.find((one) => one.id === id);
  return {
    now: Date.now(),
    meaning,
    code: runCode,
    recall: (name) => soon(RedisCache.get(memoryKey(flow, line, name))),
    service: (id) => connectionOf(id)?.service,
    ask: async (id, action, content, asked) => {
      const connection = connectionOf(id)!;
      try {
        await waitForTurn(connection, action);
        return { answer: (await sendThrough(connection, action, content)).answer };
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

/** Past messages wait beside the new ones, so nobody has to wait for them. */
const lineFor = ({ line }: FlowRun, device: string | null | undefined) => pastIn(line) + (device ?? "all");

/** Puts away what has to wait. Gives back when somebody has to look at it. */
const park = async (
  manager: EntityManager,
  run: FlowRun,
  from: Pick<FlowRun, "device" | "topic" | "receivedAt" | "origin" | "stored">,
  { step, item, how, asked }: Outcome["parked"][number],
  { problems, stuck }: Outcome,
) => {
  const line = lineFor(run, "line" in how && how.line === "flow" ? undefined : from.device);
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
    if (due > +now + DAY) {
      problems.push(problem("behind", {}, step));
      stuck.push({ step, item });
      return undefined;
    }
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
  const { skip } = run.content;
  const content = { message: item.message, found: item.found, ...(asked && { asked }), ...(skip && { skip }) };
  await manager.save(FlowRun.create({ ...from, flow, version, line, step, content, dueAt: new Date(due) }));
  return { line, after: due - +now };
};

/** `dueAt` was until when somebody had it. Now it says when it went by. */
const finished = () => ({ finishedAt: new Date(), dueAt: new Date() });

/** What the device sent. A past message is only read when it is its turn. */
const messageOf = async ({ content, stored }: FlowRun) => {
  if ("message" in content || !stored) return content.message;
  const found = await storedContent(stored);
  if (!found) throw new Error("The message isn't stored any more");
  return found.content;
};

const MOST_STUCK = 100;
const BIGGEST_STUCK = 1024 * 1024;
/** Too many, and it starts over when somebody sends it again. */
const keepStuck = (stuck: Stuck[], { content }: FlowRun): FlowRun["content"]["stuck"] => {
  const kept = stuck.map(({ step, item }) => ({ step, message: item.message, found: item.found }));
  const fits = kept.length > 0 && kept.length <= MOST_STUCK && JSON.stringify(kept).length <= BIGGEST_STUCK;
  return fits ? kept : content.stuck;
};
const together = (one: Record<string, number>, other: Record<string, number>) => {
  const all = { ...one };
  for (const [wire, count] of Object.entries(other)) all[wire] = (all[wire] ?? 0) + count;
  return all;
};

const workOnRun = async (run: FlowRun) => {
  const version = await FlowVersion.findOneByOrFail({ id: run.version as any });
  const { document } = version;
  const collect = collectsAt(document, run.step);
  const others = collect ? await FlowRun.findBy({ joined: run.id as string }) : [];
  // Collected from several messages, so it isn't about one of them any more.
  const from = collect
    ? { device: collect.settings.per === "flow" ? null : run.device, topic: null, receivedAt: null, origin: null, stored: null }
    : { device: run.device, topic: run.topic, receivedAt: run.receivedAt, origin: run.step ? run.origin : (run.id as string), stored: run.stored };
  const cameAt = ({ receivedAt }: FlowRun) => receivedAt?.getTime() ?? 0;
  const inOrder = [run, ...others].sort((a, b) => cameAt(a) - cameAt(b) || Number(a.place) - Number(b.place));
  const item = collect
    ? { message: inOrder.map(({ content }) => content.message), found: {} }
    : { message: await messageOf(run), found: run.content.found ?? {} };

  const device = await deviceAround(from.device);
  const received = receivedAround(from.topic, from.receivedAt);
  const origin = !from.origin ? undefined : from.origin === run.id ? run : await FlowRun.findOneBy({ id: from.origin as any });
  const ids = mentioned(document).connections;
  const connections = ids.length ? await Connection.findBy({ id: In(ids) as any }) : [];
  const first = origin ? await messageOf(origin) : from.stored && (await storedContent(from.stored))?.content;
  const meaning = await meaningsIn(document, device, first);
  const line = lineFor(run, from.device);
  const tools = toolsFor({ flow: run.flow, line }, connections, meaning);
  const step = document.steps.find(({ id }) => id === run.step);
  const outcome = await runFlow(document, item, { device, received }, tools, {
    step: run.step ?? undefined,
    past: step ? step.kind !== "ask" : undefined,
    asked: run.content.asked,
    skip: run.content.skip,
    stuck: run.content.stuck?.map(({ step: id, message, found }) => ({ step: id, item: { message, found } })),
  });

  const next: Parameters<typeof lookAt>[] = [];
  await db().transaction(async (manager) => {
    const parked = outcome.parked.map((one) => ({
      one,
      lock: stepLock({ flow: run.flow, line: "line" in one.how && one.how.line === "flow" ? lineFor(run, null) : line }, one.step),
    }));
    // Always in the same order, so that two never wait for each other.
    for (const lock of [...new Set(parked.map((one) => one.lock))].sort()) await alone(manager, lock);
    for (const { one } of parked) {
      const put = await park(manager, run, from, one, outcome);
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
    const failed = problems.some(({ warning }) => !warning);
    const { stuck, ...content } = run.content;
    await settle(manager, "flow_run", run, {
      state: failed ? "failed" : "done",
      wires: stuck ? together(run.wires, wires) : wires,
      problems,
      ...(failed && { content: { ...content, stuck: keepStuck(outcome.stuck, run) } }),
      // The next one in the line has to know what this one remembers.
      ...(outcome.memory.size ? {} : finished()),
    });
  });
  keepLog(run, from, outcome.logs);
  if (outcome.memory.size) {
    // After the rest is safe. The other way around, a message could count as
    // seen before without having been sent.
    for (const [name, value] of outcome.memory) {
      await soon(RedisCache.set(memoryKey(run.flow, line, name), value, pastIn(line) ? PAST_REMEMBERED_FOR : REMEMBERED_FOR));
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

// ---------- it arrived
/** Each part of an answer goes its own way, or all of it stops together. */
const inParts = (step: string | null, make: () => unknown[], answer: unknown): Partial<FlowRun>[] => {
  try {
    return make().map((message) => ({ content: { message } }));
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    const problems = [problem(error.code, error.values, step ?? undefined)];
    return [{ content: { message: answer }, state: "failed", finishedAt: new Date(), problems }];
  }
};

/** What was answered goes on along the wires, and into the flows that start from it. */
const goOnWith = async (manager: EntityManager, delivery: FlowDelivery, answer: unknown): Promise<FlowRun[]> => {
  const { flow, step, connection, device, line, content } = delivery;
  const run = await manager.findOneBy(FlowRun, { id: delivery.run as any });
  const version = run && (await manager.findOneBy(FlowVersion, { id: run.version as any }));
  // Collected from several messages, so it isn't about one of them.
  const one = run && content.received ? run : undefined;
  const from = { device, topic: one?.topic, receivedAt: one?.receivedAt };
  const next: FlowRun[] = [];
  if (run && version && leadsOn(version.document, step)) {
    const { settings } = version.document.steps.find(({ id }) => id === step)!;
    const { found = {}, message: sent } = content;
    const { skip } = run.content;
    for (const { content: part, ...more } of inParts(step, () => behindSending(settings, answer, sent), answer)) {
      next.push(
        FlowRun.create({
          ...from, ...more, flow, version: run.version, line, step,
          stored: one?.stored, origin: one ? (one.origin ?? (one.id as string)) : null,
          content: { ...part, found, ...(skip && { skip }) },
        }),
      );
    }
  }
  for (const other of await listeningTo(manager, connection)) {
    for (const more of inParts(null, () => partsOf(answer), answer)) {
      next.push(FlowRun.create({ ...from, ...more, ...other, line: pastIn(line) + (device ?? "all") }));
    }
  }
  return next.length ? manager.save(next, { chunk: 100 }) : [];
};

const nextDelivery = async (line: Line) => {
  const delivery = await claim<FlowDelivery>(line);
  if (!delivery) return false;
  const { tries, action, content } = delivery;
  const connection = await Connection.findOneBy({ id: delivery.connection as any });
  const done = (values: Partial<FlowDelivery>, manager = db().manager) => settle(manager, "flow_delivery", delivery, values);
  let since = Date.now();
  try {
    if (!connection) throw new NotSent(problem("gone").text, false);
    if (tries > triesOf(connection, action)) throw new NotSent(STOPPED, false);
    const { answer, said } = await holding("flow_delivery", delivery, async () => {
      await waitForTurn(connection, action);
      since = Date.now();
      return sendThrough(connection, action, content as Content);
    });
    keepAnswer(delivery, { ...said, arrived: true, since });
    const next = await db().transaction(async (manager) => {
      // Both or neither, so that nothing is lost and nothing goes on twice.
      await done({ state: "delivered", problem: null, finishedAt: new Date() }, manager);
      return goOnWith(manager, delivery, answer);
    });
    const lines = new Map(next.map((run) => [`${run.flow} ${run.line}`, run]));
    for (const run of lines.values()) lookAt({ table: "flow_run", flow: run.flow, line: run.line });
  } catch (error) {
    const { message, again = true, after } = error as NotSent;
    if (error instanceof NotSent) keepAnswer(delivery, { ...error.said, arrived: false, reason: message, since });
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

// ---------- starting
const EVERYWHERE = "flow-everywhere";
const OLD = "flow-old";

export const startFlows = async () => {
  await loadTemplates();
  workOn("flow_run", 10, nextRun);
  workOn("flow_delivery", 20, nextDelivery);
  QueueManager.get.worker(EVERYWHERE, (job: JobValue) =>
    job.name === OLD ? Promise.all([forgetOld(), forgetCalls(), forgetEvents(), forgetListeners()]) : lookEverywhere(),
  );
  const opts = { removeOnComplete: true, removeOnFail: 1 };
  await queue(EVERYWHERE).upsertJobScheduler(EVERYWHERE, { every: 60 * SECOND }, { name: EVERYWHERE, opts });
  await queue(EVERYWHERE).upsertJobScheduler(OLD, { every: 60 * 60 * SECOND }, { name: OLD, opts });
};
