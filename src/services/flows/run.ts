import type { FlowDocument, FlowProblem, FlowStep } from "../../models/types";
import { isObject } from "../objects";
import type { CodeInput } from "./box";
import type { Content } from "./connect";
import { START } from "./document";
import type { Meaning } from "./meaning";
import { problem, Stop } from "./problem";
import { actionOf, serviceOf } from "./services";
import { fillAction, type Item, type Parked, type Settings, STEPS } from "./steps";
import { type Look, read, references } from "./values";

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
  code(text: string, input: CodeInput): Promise<{ back: unknown; said: string[] }>;
  service(connection: string): string | undefined;
  /** `asked` is how often this step asked before. */
  ask(connection: string, action: string, content: Content, asked: number): Promise<{ answer: unknown } | { reason: string; again?: number }>;
};

/** Without `step` at the start. `past`: the step is done, it goes on behind it. */
export type Entry = { step?: string; past?: boolean; asked?: number };

export type Sent = { step: string; connection: string; action: string; content: Content };
export type Outcome = {
  /** How many messages went along each wire: "check:yes>send". */
  wires: Record<string, number>;
  sends: Sent[];
  parked: { step: string; item: Item; how: Parked; asked: number }[];
  memory: Map<string, unknown>;
  problems: (FlowProblem & { warning?: boolean })[];
};

export const MOST_MOVES = 10_000;
export const wireName = (from: string, out: string | undefined, to: string) =>
  `${from}${out ? `:${out}` : ""}>${to}`;

const usesMessage = (service: string | undefined, name: string) => {
  const action = actionOf(serviceOf(service), name);
  // A package gets all of it, because nobody knows what it uses.
  if (!action?.request && !action?.publish) return true;
  return references([action.request, action.publish]).some((reference) => /^message\b/.test(reference));
};

export const runFlow = async (
  { steps, wires }: FlowDocument,
  first: Item,
  around: Around,
  tools: Tools,
  { step: at = START, past = at === START, asked = 0 }: Entry = {},
): Promise<Outcome> => {
  const outcome: Outcome = { wires: {}, sends: [], parked: [], memory: new Map(), problems: [] };
  const byId = new Map(steps.map((step) => [step.id, step]));
  const line: { step: FlowStep; item: Item; asked: number }[] = [];
  let moves = 0;

  const goOn = (from: string, out: string | undefined, item: Item) => {
    for (const wire of wires) {
      const next = byId.get(wire.to);
      if (wire.from !== from || (wire.out ?? "") !== (out ?? "") || !next) continue;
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
        message: usesMessage(service, action) ? item.message : undefined,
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
      code: async (text, { message, found }) => (await tools.code(text, { message, found, ...around })).back,
      ask: (settings) => {
        const { connection, action, content } = order(settings);
        return tools.ask(connection, action, content, askedBefore);
      },
      send: (settings) => outcome.sends.push({ step: step.id, ...order(settings) }),
      park: (how) => outcome.parked.push({ step: step.id, item, how, asked: how.kind === "again" ? askedBefore + 1 : 0 }),
    });
    for (const { out, item: next } of ways) goOn(step.id, out, next);
  };

  const begin = byId.get(at);
  if (past) goOn(at, undefined, first);
  else if (begin) line.push({ step: begin, item: first, asked });
  for (let next = line.shift(); next; next = line.shift()) {
    const { step } = next;
    try {
      if (++moves > MOST_MOVES) throw new Stop("too_many", { most: MOST_MOVES });
      await visit(step, next.item, next.asked);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      outcome.problems.push(problem(error.code, error.values, step.id));
      if (error.code === "too_many" && moves > MOST_MOVES) break;
    }
  }
  return outcome;
};
