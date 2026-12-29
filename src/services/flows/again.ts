import { randomUUID } from "node:crypto";
import { Flow, FlowDelivery, FlowRun, FlowVersion } from "../../models";
import type { FlowDocument, FlowStep } from "../../models/types";
import { isId, isObject, onlyKnown, refuse } from "../check";
import { AGAIN, db, type Line, lookAt } from "./line";
import { byId, some } from "./lost";

/** Doing something about what is on the list: sending it again, or taking it off. */

const MOST = 10_000;

/** Some of them, or all that were on the list at a time. */
const chosen = async (body: unknown) => {
  if (!isObject(body)) return refuse("Say which messages");
  onlyKnown(body, ["deliveries", "runs", "until", "flow", "step"], "This choice");
  const { deliveries = [], runs = [], until, flow, step } = body;
  if (until === undefined) {
    const lists = [deliveries, runs];
    if (!lists.every((list) => Array.isArray(list) && list.length <= MOST && list.every(isId))) refuse("Say which messages");
    return { deliveries: deliveries as string[], runs: runs as string[] };
  }
  if (!Number.isFinite(Date.parse(String(until)))) refuse("That isn't a time");
  if (flow !== undefined && !isId(flow)) refuse("That isn't an id");
  if (step !== undefined && typeof step !== "string") refuse("That isn't a step");
  const values = [flow ?? null, step ?? null, new Date(String(until))];
  const [first, second]: { id: string }[][] = await Promise.all([
    db().query(
      `SELECT "id" FROM "flow_delivery"
        WHERE "state" = 'failed' AND ($1::uuid IS NULL OR "flow" = $1) AND ($2::text IS NULL OR "step" = $2) AND "finished_at" <= $3
        ORDER BY "place" LIMIT ${MOST}`,
      values,
    ),
    db().query(
      `SELECT "id" FROM "flow_run"
        WHERE "state" = 'failed' AND "joined" IS NULL AND ($1::uuid IS NULL OR "flow" = $1) AND "finished_at" <= $3
          AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements("problems") "p"
                                            WHERE "p"->>'step' = $2 AND "p"->>'warning' IS NULL))
        ORDER BY "place" LIMIT ${MOST}`,
      values,
    ),
  ]);
  return { deliveries: first.map(({ id }) => id), runs: second.map(({ id }) => id) };
};

const TOGETHER = 200;
const inParts = async <T>(all: T[], work: (part: T[]) => Promise<unknown>) => {
  for (let i = 0; i < all.length; i += TOGETHER) await work(all.slice(i, i + TOGETHER));
};
const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

// ---------- what was changed since then
/** Every step on a way to these, or on a way from them. */
const reached = ({ wires }: FlowDocument, ids: string[], where: "before" | "after") => {
  const [near, far] = where === "before" ? (["to", "from"] as const) : (["from", "to"] as const);
  const found = new Set<string>();
  const next = [...ids];
  for (let at = next.pop(); at; at = next.pop()) {
    for (const wire of wires) {
      if (wire[near] !== at || found.has(wire[far])) continue;
      found.add(wire[far]);
      next.push(wire[far]);
    }
  }
  return found;
};
/** What a message goes through before it comes to these steps. */
const wayTo = (document: FlowDocument, ids: string[]) => {
  const before = reached(document, ids, "before");
  return {
    steps: document.steps.filter(({ id }) => before.has(id)).map(({ id, kind, settings }) => JSON.stringify([id, kind, settings])).sort(),
    wires: document.wires
      .filter(({ from, to }) => before.has(from) && (before.has(to) || ids.includes(to)))
      .map(({ from, out = "", to }) => [from, out, to].join(" "))
      .sort(),
  };
};
/**
 * Whether the whole message can go through the new drawing. Not when it was a
 * part of a list or of a collection: the other parts would arrive twice. And
 * what a step remembered at the time is gone.
 */
const canStartOver = (before: FlowDocument, now: FlowDocument, ids: string[]) => {
  const on = (document: FlowDocument, kinds: FlowStep["kind"][]) => {
    const way = reached(document, ids, "before");
    return document.steps.some(({ id, kind }) => way.has(id) && kinds.includes(kind));
  };
  return !on(before, ["each", "collect", "remember"]) && !on(now, ["collect", "remember"]);
};

/** `anew` are the ones that went through a changed flow from its start. */
export type Again = { count: number; anew: number; left: number };
/**
 * Goes on where it stopped, so nothing arrives twice elsewhere. When a step
 * before that was changed, the message goes through the new drawing from the
 * start, but only to where it didn't arrive.
 */
export const again = async (body: unknown): Promise<Again> => {
  const { deliveries, runs } = await chosen(body);
  const lines = new Map<string, Line>();
  const look = (line: Line) => lines.set(JSON.stringify(line), line);
  const documents = new Map<string, FlowDocument>();
  const drawingOf = async (version: string) => {
    if (!documents.has(version)) {
      documents.set(version, (await FlowVersion.findOneByOrFail({ id: version as any })).document);
    }
    return documents.get(version)!;
  };
  const versions = new Map((await Flow.find()).map(({ id, version }) => [id as string, version]));
  const [there, sent] = [new Set<string>(), new Map<string, Set<string>>()];
  /** Which messages are still stored, and where they were sent already. */
  const readAbout = async (all: FlowRun[]) => {
    const stored = [...new Set(all.flatMap((one) => one.stored ?? []))];
    const [kept, went]: [{ id: string }[], { key: string; step: string }[]] = await Promise.all([
      db().query(`SELECT "id" FROM "device_streams" WHERE "id" = ANY($1::uuid[])`, [stored]),
      db().query(
        `SELECT DISTINCT "r"."flow" || ' ' || "r"."stored" AS "key", "d"."step"
           FROM "flow_run" "r" JOIN "flow_delivery" "d" ON "d"."run" = "r"."id" WHERE "r"."stored" = ANY($1::uuid[])`,
        [stored],
      ),
    ]);
    for (const { id } of kept) there.add(id);
    for (const { key, step } of went) sent.set(key, (sent.get(key) ?? new Set()).add(step));
  };
  /** From the start, to these destinations only. */
  const startOver = (run: FlowRun, now: string, drawing: FlowDocument, targets: string[]) => {
    const skip = drawing.steps.filter(({ id, kind }) => kind === "send" && !targets.includes(id)).map(({ id }) => id);
    // A line of its own: it isn't compared with other messages, and none of them waits for it.
    const line = `${AGAIN}${randomUUID()}:${run.device ?? "all"}`;
    const { flow, device, topic, receivedAt, stored } = run;
    return FlowRun.create({ flow, version: now, line, device, topic, receivedAt, stored, content: { ...(skip.length && { skip }) } });
  };
  let [count, anew] = [0, 0];

  await inParts(deliveries, async (ids) => {
    const all = await FlowDelivery.findBy({ id: some(ids), state: "failed" });
    const from = byId(await FlowRun.findBy({ id: some(all.map(({ run }) => run)) }));
    await readAbout([...from.values()]);
    for (const one of all) {
      const run = from.get(one.run);
      const now = versions.get(one.flow);
      const [before, after] = await Promise.all([run?.version, now].map((version) => version && drawingOf(version)));
      const [stepBefore, stepNow] = [before, after].map((drawing) => drawing && drawing.steps.find(({ id }) => id === one.step));
      const { message, found = {}, ...content } = one.content;
      const known = run && now && before && after && stepBefore && stepNow?.kind === "send";
      const over = known && !!run.stored && there.has(run.stored) && canStartOver(before, after, [one.step]) &&
        !same(wayTo(before, [one.step]), wayTo(after, [one.step]));
      const changed = known && (over || !same(stepBefore.settings, stepNow.settings));
      await db().transaction(async (manager) => {
        const { affected } = await manager.update(
          FlowDelivery,
          { id: one.id, state: "failed" },
          changed ? { state: "dropped" } : { state: "waiting", tries: 0, dueAt: () => "now()", finishedAt: null },
        );
        if (!affected) return;
        count++;
        if (!changed) return void look({ table: "flow_delivery", flow: one.flow, line: one.line, step: one.step });
        if (over) {
          anew++;
          const { flow, line } = await manager.save(startOver(run, now, after, [one.step]));
          return void look({ table: "flow_run", flow, line });
        }
        // Collected messages are about no single one.
        const { topic, receivedAt, stored, origin } = content.received ? run : ({} as Partial<FlowRun>);
        await manager.save(
          FlowRun.create({
            flow: one.flow,
            version: now,
            line: one.line,
            device: one.device,
            topic,
            receivedAt,
            stored,
            origin: content.received ? (origin ?? one.run) : null,
            step: one.step,
            content: { message, stuck: [{ step: one.step, message, found }] },
          }),
        );
        look({ table: "flow_run", flow: one.flow, line: one.line });
      });
    }
  });

  await inParts(runs, async (ids) => {
    const all = await FlowRun.findBy({ id: some(ids), state: "failed" });
    await readAbout(all);
    for (const one of all) {
      const now = versions.get(one.flow) ?? one.version;
      const [before, after] = await Promise.all([drawingOf(one.version), drawingOf(now)]);
      const wanted = [...new Set(one.content.stuck?.map(({ step }) => step) ?? (one.step ? [one.step] : []))];
      const goesOn = wanted.every((step) => after.steps.some(({ id }) => id === step));
      if (wanted.length && one.stored && there.has(one.stored) && canStartOver(before, after, wanted) &&
        !(goesOn && same(wayTo(before, wanted), wayTo(after, wanted)))) {
        const behind = [before, after].flatMap((drawing) => [...reached(drawing, wanted, "after")]);
        const had = sent.get(`${one.flow} ${one.stored}`);
        const targets = after.steps.filter(({ id, kind }) => kind === "send" && behind.includes(id) && !had?.has(id));
        if (targets.length) {
          await db().transaction(async (manager) => {
            const { affected } = await manager.update(FlowRun, { id: one.id, state: "failed" } as any, { state: "dropped" });
            if (!affected) return;
            const { flow, line } = await manager.save(startOver(one, now, after, targets.map(({ id }) => id)));
            look({ table: "flow_run", flow, line });
            count++;
            anew++;
          });
          continue;
        }
      }
      // A step that is gone can't go on. With "Send past messages" they go through the new drawing.
      if (!goesOn) continue;
      const { affected } = await FlowRun.update(
        { id: one.id, state: "failed" } as any,
        // Not the first try, or it would take along what others collect now.
        { state: "waiting", version: now, tries: 1, dueAt: () => "now()", finishedAt: null, problems: [] },
      );
      if (!affected) continue;
      count++;
      look({ table: "flow_run", flow: one.flow, line: one.line });
    }
  });
  for (const line of lines.values()) lookAt(line);
  return { count, anew, left: deliveries.length + runs.length - count };
};

/** Off the list. Nobody has to do anything about them. */
export const drop = async (body: unknown): Promise<{ count: number }> => {
  const { deliveries, runs } = await chosen(body);
  let count = 0;
  for (const [table, ids] of [["flow_delivery", deliveries], ["flow_run", runs]] as const) {
    const [, affected] = await db().query(
      `UPDATE "${table}" SET "state" = 'dropped', "updated_at" = now() WHERE "id" = ANY($1::uuid[]) AND "state" = 'failed'`,
      [ids],
    );
    count += affected;
  }
  return { count };
};
