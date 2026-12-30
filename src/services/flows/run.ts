import type { FlowDocument, FlowProblem, FlowStep } from "../../models/types";
import { isObject } from "../objects";
import type { CodeInput } from "./box";
import type { Content } from "./connect";
import { START } from "./document";
import type { Meaning } from "./meaning";
import { problem, Stop } from "./problem";
import { actionOf, serviceOf } from "./services";
import { fillAction, type Item, type Parked, type Settings, STEPS, type Way } from "./steps";
import { type Look, read } from "./values";

/**
 * Takes one message through a drawing. It changes nothing by itself: it gives
 * back what has to be sent, what has to wait and what to remember. So the same
 * code runs a published flow and tries out a draft.
 */

/** What is known about the message besides its content. */
export type Around = { device: Record<string, unknown> | null; received: Record<string, unknown> | null };

/** The rest of the world. */
export type Tools = {
  now: number;
  recall(name: string): Promise<unknown>;
  meaning(highlight: string): Meaning[];
  code(text: string, input: CodeInput): Promise<{ back?: unknown; said: string[]; stop?: Stop }>;
  service(connection: string): string | undefined;
  /** `asked` is how often this step asked before. */
  ask(connection: string, action: string, content: Content, asked: number, step: string): Promise<{ answer: unknown } | { reason: string; again?: number }>;
  /** For a trial: why a step can't do anything yet, and what happens at each step. */
  unfinished?(step: string): FlowProblem[];
  watch?(visit: Visit): void;
};
export type Visit = {
  step: FlowStep;
  item: Item;
  ways: Way[];
  sends: Sent[];
  parked: Outcome["parked"];
  logs: Logged[];
  problems: Outcome["problems"];
};

/** `past`: the step is done, it goes on behind it. */
export type Stuck = { step: string; item: Item; past?: boolean };
/**
 * Without `step` at the start. With `stuck` it goes on at these steps instead.
 * `skip` has steps that get nothing.
 */
export type Entry = { step?: string; past?: boolean; asked?: number; skip?: string[]; stuck?: Stuck[] };

export type Sent = { step: string; connection: string; action: string; content: Content };
/** What a step wrote down for people who look. */
export type Logged = { step: string; value: unknown; found?: Item["found"] };
export type Outcome = {
  /** How many messages went along each wire: "check:yes>send". */
  wires: Record<string, number>;
  sends: Sent[];
  parked: { step: string; item: Item; how: Parked; asked: number }[];
  memory: Map<string, unknown>;
  logs: Logged[];
  /** The messages that a step could do nothing with. */
  stuck: Stuck[];
  problems: (FlowProblem & { warning?: boolean })[];
};

export const MOST_MOVES = 10_000;
export const wireName = (from: string, out: string | undefined, to: string) =>
  `${from}${out ? `:${out}` : ""}>${to}`;

export const runFlow = async (
  { steps, wires }: FlowDocument,
  first: Item,
  around: Around,
  tools: Tools,
  { step: at = START, past = at === START, asked = 0, skip = [], stuck }: Entry = {},
): Promise<Outcome> => {
  const outcome: Outcome = { wires: {}, sends: [], parked: [], memory: new Map(), logs: [], stuck: [], problems: [] };
  const byId = new Map(steps.map((step) => [step.id, step]));
  const line: { step: FlowStep; item: Item; asked: number }[] = [];
  let moves = 0;

  const goOn = (from: string, out: string | undefined, item: Item) => {
    for (const wire of wires) {
      const next = byId.get(wire.to);
      if (wire.from !== from || (wire.out ?? "") !== (out ?? "") || !next || skip.includes(next.id)) continue;
      const name = wireName(from, out, wire.to);
      outcome.wires[name] = (outcome.wires[name] ?? 0) + 1;
      line.push({ step: next, item, asked: 0 });
    }
  };

  const visit = async (step: FlowStep, item: Item, askedBefore: number) => {
    const all = { message: item.message, found: item.found, ...around };
    const look: Look = ([root, ...rest]) =>
      root === "highlight" ? tools.meaning(rest[0])[0]?.value : read(all, [root, ...rest]);
    const note = (code: Parameters<typeof problem>[0], values = {}) => {
      const same = outcome.problems.some((one) => one.warning && one.step === step.id && one.code === code);
      if (!same) outcome.problems.push({ ...problem(code, values, step.id), warning: true });
    };
    const order = ({ connection, action, values }: Settings) => {
      const service = tools.service(connection);
      const found = actionOf(serviceOf(service), action);
      if (!found) throw new Stop("gone");
      const content: Content = {
        step: fillAction(found, isObject(values) ? values : {}, look),
        message: item.message,
        found: item.found,
        ...around,
      };
      return { connection, action, content } as Omit<Sent, "step">;
    };
    const ways = await STEPS[step.kind].run(step.settings, {
      step,
      item,
      look,
      now: tools.now,
      meaning: tools.meaning,
      warn: note,
      leads: (out) => wires.some((wire) => wire.from === step.id && wire.out === out),
      recall: async (name) => {
        const key = `${step.id} ${name}`;
        return outcome.memory.has(key) ? outcome.memory.get(key) : tools.recall(key);
      },
      remember: (name, value) => outcome.memory.set(`${step.id} ${name}`, value),
      code: async (text, { message, found }) => {
        const { back, said, stop } = await tools.code(text, { message, found, ...around });
        outcome.logs.push(...said.map((value) => ({ step: step.id, value })));
        if (stop) throw stop;
        return back;
      },
      log: (value, found) => outcome.logs.push({ step: step.id, value, ...(found && { found }) }),
      ask: (settings) => {
        const { connection, action, content } = order(settings);
        return tools.ask(connection, action, content, askedBefore, step.id);
      },
      send: (settings) => outcome.sends.push({ step: step.id, ...order(settings) }),
      park: (how) => outcome.parked.push({ step: step.id, item, how, asked: how.kind === "again" ? askedBefore + 1 : 0 }),
    });
    for (const { out, item: next } of ways) goOn(step.id, out, next);
    return ways;
  };

  const begin = byId.get(at);
  if (stuck) {
    for (const { step, item, past: done } of stuck) {
      if (done) goOn(step, undefined, item);
      else if (byId.has(step)) line.push({ step: byId.get(step)!, item, asked: 0 });
    }
  } else if (past) goOn(at, undefined, first);
  else if (begin) line.push({ step: begin, item: first, asked });
  for (let next = line.shift(); next; next = line.shift()) {
    const { step, item } = next;
    const before = { sends: outcome.sends.length, parked: outcome.parked.length, logs: outcome.logs.length, problems: outcome.problems.length };
    let ways: Way[] = [];
    const unfinished = tools.unfinished?.(step.id) ?? [];
    outcome.problems.push(...unfinished);
    try {
      if (++moves > MOST_MOVES) throw new Stop("too_many", { most: MOST_MOVES });
      if (!unfinished.length) ways = await visit(step, item, next.asked);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      outcome.problems.push(problem(error.code, error.values, step.id));
      outcome.stuck.push({ step: step.id, item });
      if (error.code === "too_many" && moves > MOST_MOVES) break;
    }
    tools.watch?.({
      step,
      item,
      ways,
      sends: outcome.sends.slice(before.sends),
      parked: outcome.parked.slice(before.parked),
      logs: outcome.logs.slice(before.logs),
      problems: outcome.problems.slice(before.problems),
    });
  }
  return outcome;
};
