import {
  FLOW_SOURCES,
  FLOW_STEPS,
  type FlowCheck,
  type FlowDocument,
  type FlowProblem,
  type FlowStep,
  type FlowStepKind,
  type Service,
} from "../../models/types";
import { isObject } from "../objects";
import { readCode } from "./box";
import { problem, type ProblemCode, Stop } from "./problem";
import { actionOf, canUse, serviceOf } from "./services";
import { type Checker, outsOf, type Settings, STEPS } from "./steps";
import { checkTopic, isPattern } from "./topics";
import { fillAll, parsePath, references } from "./values";

/** The drawing: what may be saved, and what has to be right before it runs. */

const MOST_STEPS = 100;
const MOST_WIRES = 300;
/** A request to the API holds 100 KB. */
const LONGEST = 90 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const START = "start";

export const emptyFlow = (): FlowDocument => ({
  format: 1,
  start: { from: { kind: "everything" }, topics: [] },
  steps: [],
  wires: [],
});

/**
 * A draft may be unfinished, but it has to be a drawing. Throws a reason, and
 * leaves out what doesn't belong in one.
 */
export const readDocument = (value: unknown): FlowDocument => {
  const refuse = (reason: string): never => {
    throw new Error(reason);
  };
  if (!isObject(value)) return refuse("The flow is missing");
  if (value.format !== 1) refuse("This flow is from another version of Hyphen");
  if (JSON.stringify(value).length > LONGEST) refuse("The flow is too big");
  // The database can't look into a drawing that holds one.
  if (/\\u0000/.test(JSON.stringify(value))) refuse("The flow holds a character that can't be saved");
  const { start, steps, wires, layout } = value;
  const from = isObject(start) ? start.from : undefined;
  if (!isObject(from) || !FLOW_SOURCES.includes(from.kind as "site")) return refuse("The flow has no start");
  const topics = (start as Settings).topics ?? [];
  if (!Array.isArray(topics) || topics.length > 50 || !topics.every((topic) => typeof topic === "string")) {
    refuse("The topics must be a list");
  }
  if (!Array.isArray(steps) || steps.length > MOST_STEPS) return refuse(`A flow has at most ${MOST_STEPS} steps`);
  const ids = steps.map((step) => step?.id);
  const tidySteps = steps.map((step) => {
    if (!isObject(step) || !FLOW_STEPS.includes(step.kind as FlowStepKind)) return refuse("There is no such step");
    const { id, kind, title, settings } = step as FlowStep;
    if (typeof id !== "string" || !ID.test(id) || id === START) refuse("A step needs an id of small letters, numbers and dashes");
    if (ids.indexOf(id) !== ids.lastIndexOf(id)) refuse("Two steps have the same id");
    if (!isObject(settings)) refuse("The settings of a step are missing");
    return { id, kind, ...(title && { title: String(title).slice(0, 100) }), settings };
  });
  if (!Array.isArray(wires) || wires.length > MOST_WIRES) return refuse(`A flow has at most ${MOST_WIRES} wires`);
  const tidyWires = wires.map((wire) => {
    const { from: begin, out, to } = (wire ?? {}) as Settings;
    if (![begin, to, out ?? ""].every((end) => typeof end === "string" && end.length <= 40)) refuse("A wire goes from one step to another");
    return { from: begin, ...(out && { out }), to };
  });
  const places = (isObject(layout) ? Object.entries(layout) : []) as [string, { x: number; y: number }][];
  const tidyLayout = places.filter(
    ([id, place]) => (id === START || ids.includes(id)) && [place?.x, place?.y].every(Number.isFinite),
  );
  return {
    format: 1,
    start: { from: { kind: from.kind as "site", ...(from.kind !== "everything" && from.id ? { id: String(from.id) } : {}) }, topics },
    steps: tidySteps,
    wires: tidyWires,
    layout: Object.fromEntries(tidyLayout.map(([id, { x, y }]) => [id, { x, y }])),
  };
};

/** Everything else that a flow points at, by id. */
export const mentioned = ({ steps }: FlowDocument) => {
  const uses = steps.filter(({ kind }) => kind === "ask" || kind === "send");
  const highlights = steps.flatMap(({ kind, settings }) => [
    ...(kind === "fields" && Array.isArray(settings.rename) ? settings.rename.map((one) => one?.highlight) : []),
    ...references(settings).map(parsePath).filter((path) => path?.[0] === "highlight").map((path) => path![1]),
  ]);
  const strings = (all: unknown[]) => [...new Set(all.filter((one) => typeof one === "string"))] as string[];
  return {
    connections: strings(uses.map(({ settings }) => settings.connection)),
    highlights: strings(highlights),
  };
};

/** Every step on a way to these, or on a way from them. */
export const reached = ({ wires }: FlowDocument, ids: string[], where: "before" | "after") => {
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
export const leadsOn = ({ wires }: FlowDocument, id: string) => wires.some(({ from }) => from === id);
export const sendsIn = ({ steps }: FlowDocument) => steps.filter(({ kind }) => kind === "send");
/** Where a message goes first. What is behind them waits for their answer. */
export const firstSends = (document: FlowDocument) => {
  const sends = sendsIn(document).map(({ id }) => id);
  return sends.filter((id) => {
    const before = reached(document, [id], "before");
    return !sends.some((other) => before.has(other));
  });
};

/** What of it exists. */
export type Known = {
  start: boolean;
  /** Connections whose answers come back into this flow, maybe through others. */
  round?: string[];
  highlights: string[];
  connections: { id: string; service: string }[];
};

// ---------- the order of the steps
const inOrder = ({ steps, wires }: FlowDocument) => {
  const left = new Map(steps.map((step) => [step.id, step]));
  const order: FlowStep[] = [];
  const comesFrom = (id: string) => wires.filter((wire) => wire.to === id).map((wire) => wire.from);
  for (let more = true; more; ) {
    more = false;
    for (const [id, step] of left) {
      if (comesFrom(id).some((from) => left.has(from))) continue;
      order.push(step);
      left.delete(id);
      more = true;
    }
  }
  return { order, inCircle: [...left.keys()] };
};

/** What a step knows: on every way that leads here, or only on some. */
type Scope = { always: Set<string>; sometimes: Set<string> };
const ROOTS = ["message", "device", "received", "highlight"];
/** Highlights say what a device means, not what another system answers. */
const rootsOf = ({ start }: FlowDocument) =>
  start.from.kind === "connection" ? ROOTS.filter((root) => root !== "highlight") : ROOTS;
const nameOf = ([root, name]: string[]) => (root === "found" ? `found.${name}` : root);

const scopesOf = (document: FlowDocument, order: FlowStep[]) => {
  const { wires } = document;
  const roots = rootsOf(document);
  const after = new Map<string, Scope>([[START, { always: new Set(roots), sometimes: new Set(roots) }]]);
  const before = new Map<string, Scope>();
  for (const { id, kind, settings } of order) {
    const from = wires.filter((wire) => wire.to === id).flatMap((wire) => after.get(wire.from) ?? []);
    if (!from.length) continue;
    const sometimes = new Set(from.flatMap((scope) => [...scope.sometimes]));
    const always = new Set([...sometimes].filter((name) => from.every((scope) => scope.always.has(name))));
    before.set(id, { always, sometimes });
    const { gives, forgets } = STEPS[kind];
    const gone = (forgets?.(settings) ?? []) as string[];
    const stays = (names: Set<string>) =>
      new Set([
        ...[...names].filter((name) => !gone.includes(name.split(".")[0])),
        ...(gives?.(settings) ?? []).filter(Boolean).map((name) => `found.${name}`),
      ]);
    after.set(id, { always: stays(always), sometimes: stays(sometimes) });
  }
  return before;
};

// ---------- the values for an action
/** Whether its references can be read. If not, that is told as a problem of its own. */
const isFilled = (value: unknown) => references(value).every(parsePath);
const checkAction = ({ say }: Checker, service: Service, settings: Settings, use: "send" | "ask") => {
  const action = actionOf(service, settings.action);
  if (!action || !canUse(action, use)) return say("no_action", { setting: "action" });
  const values = isObject(settings.values) ? settings.values : {};
  for (const { key, kind, title, optional, choices, default: usual } of action.fields ?? []) {
    const value = values[key];
    const names = { what: title ?? key, setting: `values.${key}` };
    if (value === undefined || value === null || value === "") {
      if (!optional && usual === undefined) say("missing", names);
      continue;
    }
    const later = references(value).length > 0;
    const fine =
      kind === "json" ||
      (kind === "pairs"
        ? isObject(value)
        : kind === "yes-no"
          ? later || typeof value === "boolean"
          : kind === "number"
            ? later || (typeof value === "number" && Number.isFinite(value))
            : kind === "choice"
              ? later || choices!.includes(value as string)
              : typeof value === "string" && (kind !== "path" || /^[/?]/.test(value)));
    if (!fine) say("wrong", names);
    if (kind === "topic" && fine) {
      const reason = checkTopic(isFilled(value) ? fillAll(value as string, () => "x", (part) => part) : String(value));
      if (reason) say(reason.code, { ...names, ...reason.values });
    }
  }
};

export const checkDocument = async (document: FlowDocument, known: Known): Promise<FlowCheck> => {
  const problems: FlowProblem[] = [];
  const warnings: FlowProblem[] = [];
  const say = (code: ProblemCode, values = {}, step?: string) => void problems.push(problem(code, values, step));
  const warn = (code: ProblemCode, values = {}, step?: string) => void warnings.push(problem(code, values, step));
  const { start, steps, wires } = document;

  if (!known.start) say("no_start", { kind: start.from.kind }, START);
  for (const topic of start.topics) if (!isPattern(topic)) say("topic_form", { topic }, START);
  if (!steps.length) {
    say("no_steps");
    return { problems, warnings };
  }
  if (!steps.some(({ kind }) => kind === "send")) warn("sends_nothing");

  const byId = new Map(steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  for (const { from, out = "", to } of wires) {
    const begin = byId.get(from);
    if ((from !== START && !begin) || !byId.has(to)) {
      say("wire_end", {}, begin ? from : byId.has(to) ? to : undefined);
      continue;
    }
    if (begin ? !outsOf(begin).includes(out) : out) say("wire_out", { out }, from);
    const same = [from, out, to].join(" ");
    if (seen.has(same)) say("wire_twice", {}, from);
    seen.add(same);
  }
  const { order, inCircle } = inOrder(document);
  for (const id of inCircle) say("circle", {}, id);

  const scopes = scopesOf(document, order);
  for (const step of order) {
    const { id, kind, settings } = step;
    const scope = scopes.get(id);
    if (!scope) warn("not_reached", {}, id);
    if (!["send", "log"].includes(kind) && !wires.some((wire) => wire.from === id)) warn("goes_nowhere", {}, id);
    const checker: Checker = {
      say: (code, values) => say(code, values, id),
      warn: (code, values) => warn(code, values, id),
      highlight: (highlight) => {
        if (!known.highlights.includes(highlight as string)) say("no_highlight", {}, id);
      },
      connection: (values, use) => {
        const connection = known.connections.find((one) => one.id === values.connection);
        const service = serviceOf(connection?.service);
        if (!service) say("no_connection", { setting: "connection" }, id);
        else checkAction(checker, service, values, use);
        if (use === "send" && known.round?.includes(connection?.id ?? "")) say("goes_round", {}, id);
      },
      code: async (text) => {
        try {
          await readCode(text);
        } catch (error) {
          if (!(error instanceof Stop)) throw error;
          say(error.code, error.values, id);
        }
      },
    };
    await STEPS[kind].check(settings, checker);
    // Code has its own names, and no references.
    for (const reference of new Set(kind === "code" ? [] : references(settings))) {
      const path = parsePath(reference);
      const root = path?.[0] ?? "";
      if (!path || ![...ROOTS, "found"].includes(root) || (["found", "highlight"].includes(root) && !path[1])) {
        checker.say("no_path", { reference });
        continue;
      }
      if (root === "highlight") checker.highlight(path[1]);
      if (!scope || scope.always.has(nameOf(path))) continue;
      if (scope.sometimes.has(nameOf(path))) checker.warn("not_always_there", { reference });
      else checker.say("not_there", { reference });
    }
  }
  return { problems, warnings };
};
