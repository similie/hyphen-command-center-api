import { NotFoundError } from "@similie/ellipsies";
import { Flow, type FlowRun, FlowVersion } from "../../models";
import type { FlowLogLine } from "../../models/types";
import { isId } from "../check";
import { devicesOf, keep, kept } from "./kept";
import type { Logged } from "./run";

/** What the steps of a flow wrote down, for people who want to see what happens in it. */
const KEPT = 50;
const LONGEST = 16 * 1024;

type Line = Omit<FlowLogLine, "device"> & { device?: string | null; order: [number, number] };
const keyOf = (flow: string, step: string) => `flow-log:${flow}:${step}`;

/** As text, because a value that isn't there has none. */
const written = (value: unknown) => JSON.stringify(value) ?? "";

export const keepLog = (
  { id, flow, place }: FlowRun,
  { device, topic }: Pick<FlowRun, "device" | "topic">,
  logs: Logged[],
) => {
  if (!logs.length) return;
  const at = new Date().toISOString();
  const lists = new Map<string, Line[]>();
  // From the end, because a long list can write much more than is kept.
  for (let n = logs.length - 1; n >= 0; n--) {
    const { step, value, found } = logs[n];
    const key = keyOf(flow, step);
    const lines = lists.get(key) ?? lists.set(key, []).get(key)!;
    if (lines.length >= KEPT) continue;
    const [text, more = ""] = [written(value), found && written(found)];
    lines.unshift({
      id: `${id}-${n}`,
      step,
      device,
      ...(topic && { topic }),
      at,
      text: text.slice(0, LONGEST),
      ...(more && { found: more.slice(0, LONGEST) }),
      ...(Math.max(text.length, more.length) > LONGEST && { cut: true }),
      order: [Number(place), n],
    });
  }
  keep(lists, KEPT);
};

/** The newest first, of one step or of all that are in the drawing that runs. */
export const logOf = async (id: string, step?: string): Promise<FlowLogLine[]> => {
  const flow = isId(id) ? await Flow.findOneBy({ id: id as any }) : null;
  if (!flow) throw new NotFoundError("There is no such flow");
  const version = flow.version ? await FlowVersion.findOneBy({ id: flow.version as any }) : null;
  const writes = (version?.document.steps ?? []).filter(
    (one) => (one.kind === "log" || one.kind === "code") && (!step || one.id === step),
  );
  const lines = (await Promise.all(writes.map((one) => kept<Line>(keyOf(id, one.id), KEPT)))).flat();
  lines.sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at) || b.order[0] - a.order[0] || b.order[1] - a.order[1],
  );
  const deviceOf = await devicesOf(lines);
  return lines.map(({ device, order: _order, ...line }) => ({ ...line, device: deviceOf(device) }));
};
