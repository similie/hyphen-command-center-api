import { In, NotFoundError } from "@similie/ellipsies";
import { Connection, Device } from "../../models";
import type { FlowDocument, FlowProblem, FlowTrial, FlowVisit, StoredMessage } from "../../models/types";
import { isId, isObject, onlyKnown, refuse } from "../check";
import { runCode } from "./box";
import { NotSent, preview, sendThrough } from "./connect";
import { lastAnswer, messagesFrom } from "./answers";
import { leadsOn, mentioned, sendsIn } from "./document";
import { deviceAround, meaningsIn, receivedAround } from "./known";
import { checkFlowDocument, documentFrom } from "./manage";
import { Stop } from "./problem";
import { type Around, type Entry, type Outcome, runFlow, type Stuck, type Tools } from "./run";
import { actionOf, answersOn, serviceOf } from "./services";
import { behindSending } from "./steps";
import { isFor, newestFor, sensorsOf, storedMessage } from "./stored";
import { waitForTurn } from "./work";

/**
 * Takes one message through a drawing and says what every step made of it.
 * Nothing is sent, nothing waits and nothing is remembered.
 */

/** So many messages are shown for each step, and so much of them in all. */
const MOST_VISITS = 20;
const MOST_SHOWN = 2 * 1024 * 1024;
const SECONDS = 20;
const MOST_ASKED = 3;
/** These are about how it is drawn. The step itself can do its work. */
const DRAWING = ["no_steps", "sends_nothing", "no_start", "wire_end", "wire_out", "wire_twice", "circle", "not_reached", "goes_nowhere"];

type Trial = {
  document: FlowDocument;
  connections: Connection[];
  unfinished: Map<string, FlowProblem[]>;
  /** What another system would say, by step. */
  answers: Record<string, unknown>;
  /** For steps that send, and lead on: what the other system said last. */
  last: Map<string, { value: unknown; at?: string }>;
  /** Steps that really may ask. */
  ask: string[];
  until: number;
};
type Asked = Pick<StoredMessage, "topic" | "receivedAt" | "content"> & { device?: Device | null };

const requestFor = (connection: Connection | undefined, action: string, content: Parameters<typeof preview>[2]) => {
  try {
    return { request: connection && preview(connection, action, content) };
  } catch (error) {
    if (!(error instanceof Stop || error instanceof NotSent || error instanceof TypeError)) throw error;
    const failed = error instanceof Stop ? error : new Stop("failed", { reason: error.message });
    return { failed };
  }
};

const goThrough = async (trial: Trial, asked: Asked, memory: Map<string, unknown>) => {
  const { document, connections, unfinished, answers, last, ask, until } = trial;
  const steps: FlowTrial["steps"] = {};
  const wires: FlowTrial["wires"] = {};
  const remembered = new Map(memory);
  let shown = 0;
  let asks = 0;

  const device = await deviceAround(asked.device?.id as string | undefined);
  const whole: Around = { device, received: receivedAround(asked.topic, asked.receivedAt) };
  const meaning = await meaningsIn(document, device, asked.content);
  const connectionOf = (id: string) => connections.find((one) => one.id === id);
  const wouldAsk = new Map<string, FlowVisit["asks"]>();
  /** Behind a step that sends, as if it had arrived. */
  let behind: Stuck[] = [];
  const goesOn = ({ id, settings }: FlowDocument["steps"][number], item: Stuck["item"], visit: FlowVisit) => {
    const written = Object.hasOwn(answers, id);
    const known = written ? { value: answers[id], at: undefined } : last.get(id);
    if (!known || written || known.at) {
      visit.answer = { from: written ? "you" : known ? "last" : "nobody", ...(known?.at && { at: known.at }) };
    }
    if (!known) return;
    try {
      const items = behindSending(settings, known.value, item.message).map((message) => ({ ...item, message }));
      visit.went = items;
      behind.push(...items.map((one) => ({ step: id, item: one, past: true })));
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      visit.problems = [...visit.problems, { step: id, code: error.code, values: error.values, text: error.message }];
    }
  };

  const tools: Tools = {
    now: asked.receivedAt.getTime(),
    meaning,
    recall: async (name) => remembered.get(name),
    service: (id) => connectionOf(id)?.service,
    code: async (text, input) => {
      if (Date.now() > until) throw new Stop("too_long", { seconds: SECONDS });
      return runCode(text, input);
    },
    unfinished: (step) => unfinished.get(step) ?? [],
    ask: async (id, action, content, _asked, step) => {
      const connection = connectionOf(id);
      const { request, failed } = requestFor(connection, action, content);
      if (failed) throw failed;
      wouldAsk.set(step, request);
      if (Object.hasOwn(answers, step)) return { answer: answers[step] };
      // `again` keeps it here, as when the other system is away.
      if (!connection || !ask.includes(step) || asks++ >= MOST_ASKED) return { reason: "", again: 1 };
      try {
        await waitForTurn(connection, action);
        return { answer: (await sendThrough(connection, action, content)).answer };
      } catch (error) {
        if (!(error instanceof NotSent)) throw error;
        return { reason: error.message };
      }
    },
    watch: ({ step, item, ways, sends, parked, logs, problems }) => {
      const at = (steps[step.id] ??= { count: 0, visits: [] });
      at.count++;
      const requests = sends.map(({ connection, action, content }) => requestFor(connectionOf(connection), action, content));
      for (const { failed } of requests) {
        if (failed) problems = [...problems, { step: step.id, code: failed.code, values: failed.values, text: failed.message }];
      }
      const visit: FlowVisit = { came: item, went: ways.map(({ out, item: next }) => ({ ...next, ...(out && { out }) })), problems };
      if (sends.length && leadsOn(document, step.id) && !requests[0]?.failed) goesOn(step, item, visit);
      if (at.visits.length >= MOST_VISITS) return;
      if (requests[0]?.request) visit.sends = requests[0].request;
      const [waits] = parked;
      if (waits && waits.how.kind !== "again") visit.waits = { kind: waits.how.kind, seconds: waits.how.seconds };
      if (logs.length) visit.logged = logs.map(({ value }) => value);
      if (step.kind === "ask") visit.asks = wouldAsk.get(step.id);
      shown += JSON.stringify(visit).length;
      at.visits.push(shown > MOST_SHOWN ? { problems: visit.problems } : visit);
    },
  };

  const run = async (item: Stuck["item"], around: Around, using: Tools, entry?: Entry) => {
    const collected = new Map<string, unknown[]>();
    // What waits goes on at once. Each step only leads to later ones, so this ends.
    for (let next: Entry | undefined = entry ?? {}; next; ) {
      const outcome: Outcome = await runFlow(document, item, around, using, next);
      for (const [wire, count] of Object.entries(outcome.wires)) wires[wire] = (wires[wire] ?? 0) + count;
      for (const [name, value] of outcome.memory) remembered.set(name, value);
      const waited: Stuck[] = [];
      for (const { step, item: one, how } of outcome.parked) {
        if (how.kind === "collect") collected.set(step, [...(collected.get(step) ?? []), one.message]);
        else if (how.kind !== "again") waited.push({ step, item: one, past: true });
      }
      waited.push(...behind);
      behind = [];
      next = waited.length ? { stuck: waited } : undefined;
    }
    for (const [step, messages] of collected) {
      const { settings } = document.steps.find(({ id }) => id === step)!;
      // It is about several messages now, and maybe about several devices.
      const after = { device: settings.per === "flow" ? null : around.device, received: null };
      await run({ message: messages, found: {} }, after, { ...using, meaning: () => [] }, { step, past: true });
    }
  };
  await run({ message: asked.content, found: {} }, whole, tools);
  return { steps, wires, memory: remembered };
};

/** A stored message, maybe with something changed in it, or one that somebody wrote. */
const messageFrom = async (value: unknown): Promise<Asked> => {
  if (!isObject(value)) return refuse("Choose a message");
  onlyKnown(value, ["stored", "device", "topic", "content"], "A message");
  const { stored, device: id, topic, content } = value;
  if (stored !== undefined) {
    const found = isId(stored) ? await storedMessage(stored) : undefined;
    if (!found) throw new NotFoundError("This message isn't stored any more");
    const device = await Device.findOneBy({ id: found.device.id as any });
    return { ...found, device, ...("content" in value && { content }) };
  }
  if (content === undefined) return refuse("The message is empty");
  if (topic !== undefined && (typeof topic !== "string" || topic.length > 256)) refuse("The topic isn't right");
  const device = isId(id) ? await Device.findOneBy({ id: id as any }) : null;
  if (id !== undefined && !device) refuse("There is no such device");
  return { device, topic: (topic as string) || "", receivedAt: new Date(), content };
};

/** What the message before this one left behind, for steps that compare with it. */
const memoryBefore = async (trial: Trial, { device, receivedAt }: Asked) => {
  const none = new Map<string, unknown>();
  if (!device || !trial.document.steps.some(({ kind }) => kind === "changed" || kind === "remember")) return none;
  const [last] = await newestFor(trial.document.start, { before: receivedAt, most: 1, device: device.id as string });
  if (!last) return none;
  return (await goThrough({ ...trial, ask: [] }, { ...last, device }, none)).memory;
};

const lastFor = async (document: FlowDocument, connections: Connection[], device?: string): Promise<Trial["last"]> => {
  const steps = sendsIn(document).filter(({ id }) => leadsOn(document, id));
  const all = await Promise.all(
    steps.map(async ({ id, settings }) => {
      const connection = connections.find((one) => one.id === settings.connection);
      if (!connection) return [];
      const action = actionOf(serviceOf(connection.service), settings.action);
      // The message broker never says anything.
      if (action && !answersOn(action)) return [[id, { value: undefined }] as const];
      const found = await lastAnswer(connection.id as string, settings.action, device);
      return found ? [[id, { value: found.value, at: found.at }] as const] : [];
    }),
  );
  return new Map(all.flat());
};

export const tryFlow = async (body: unknown): Promise<FlowTrial> => {
  if (!isObject(body)) return refuse("The flow is missing");
  onlyKnown(body, ["document", "message", "answers", "ask"], "A trial");
  const { answers = {}, ask = [] } = body;
  if (!isObject(answers)) return refuse("The answers belong to a step");
  if (!Array.isArray(ask) || !ask.every((step) => typeof step === "string")) return refuse("Say which steps may ask");
  const document = documentFrom(body.document);
  const asked = await messageFrom(body.message);
  const { problems } = await checkFlowDocument(document);
  const unfinished = new Map<string, FlowProblem[]>();
  for (const one of problems) {
    if (one.step && !DRAWING.includes(one.code)) unfinished.set(one.step, [...(unfinished.get(one.step) ?? []), one]);
  }
  const ids = mentioned(document).connections.filter(isId);
  const connections = ids.length ? await Connection.findBy({ id: In(ids) as any }) : [];
  const last = await lastFor(document, connections, asked.device?.id as string | undefined);
  const trial: Trial = { document, connections, unfinished, answers, last, ask, until: Date.now() + SECONDS * 1000 };
  const { steps, wires } = await goThrough(trial, asked, await memoryBefore(trial, asked));
  const { device, topic } = asked;
  const { kind } = document.start.from;
  // Everything a system answers comes in.
  const taken = kind === "connection" || (!!device && isFor(document.start, device, topic, await sensorsOf(device)));
  return { taken, wires, steps };
};

const AT_ONCE = 25;
export const messagesFor = async (body: unknown): Promise<StoredMessage[]> => {
  if (!isObject(body)) return refuse("The start of the flow is missing");
  onlyKnown(body, ["start", "before"], "A question for messages");
  const { start } = documentFrom({ format: 1, start: body.start, steps: [], wires: [] });
  const before = body.before === undefined ? new Date() : new Date(String(body.before));
  if (!Number.isFinite(+before)) refuse("That isn't a time");
  const { kind, id } = start.from;
  if (id !== undefined && !isId(id)) return [];
  if (kind === "connection") return id ? messagesFrom(id, before) : [];
  return newestFor(start, { before, most: AT_ONCE });
};
