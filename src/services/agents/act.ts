import { CommandDescription, DeviceConfig } from "../../models";
import { DeviceConfigActionType, DeviceConfigEnum, type CommandMeta } from "../../models/types";
import { refuse } from "../check";
import { accepts, answerTime, cancelCommand, closest, giveCommand, sameWaiting } from "../commands";
import { forAgents } from "./functions";
import { countOrder, oneAtATime } from "./limit";
import { byNameOrIdentity, namesOn, orderInWords, passed } from "./look";
import type { Call } from "./tools";
import type { Agent } from "./who";

/** What an assistant can have a device do. One device at a time, and nothing late by accident. */

const { FUNCTION, VARIABLE } = DeviceConfigActionType;
const MINUTE = 60_000;
/** Assistants give up on a tool after half a minute or so, and a device may take longer. */
const patience = () => (Number(process.env.AGENT_ANSWER_SECONDS) || 20) * 1000;

export const takes = ({ input: { kind, min, max, whole, unit, choices } }: CommandDescription) => {
  if (kind === "none") return "no value";
  if (kind === "choice") return `one of these: ${choices!.map(({ value, label }) => `${value} (${label})`).join(", ")}`;
  const limits =
    min !== undefined && max !== undefined
      ? ` from ${min} to ${max}`
      : min !== undefined
        ? ` of ${min} or more`
        : max !== undefined
          ? ` of ${max} or less`
          : "";
  return `a ${whole ? "whole " : ""}number${limits}${unit ? ` (${unit})` : ""}`;
};
export const isTaken = (about: CommandDescription, value: string) =>
  about.input.kind === "none" ? !value.trim() : accepts(about, value);

/** What came of it, once the device answered or somebody has waited long enough. */
const outcome = async (id: string) => {
  const end = Date.now() + patience();
  for (;;) {
    const order = await DeviceConfig.findOneByOrFail({ id: id as any });
    const meta = order.meta as CommandMeta;
    const open = order.state === DeviceConfigEnum.WAITING && order.sentCount && !passed(meta.answerBy);
    if (!open || Date.now() >= end) return order;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

const NOTES: Record<string, string> = {
  "sent, no answer yet": "The device may still answer. list_orders says what came of it.",
  "sent, and nobody knows whether it worked":
    "No answer doesn't mean that nothing happened. Look at the device before you run it again.",
};

type Order = { device: string; name: string; value?: string; wait_minutes?: number };

const give = async (
  agent: Agent,
  type: DeviceConfigActionType,
  { device: asked, name: said, value = "", wait_minutes: wait }: Order,
  call: Call,
  onlySafe = false,
) => {
  if (!call.rules.control) {
    refuse("Agents can't reach devices in this Hyphen. An admin can allow it there, under Agents.");
  }
  const what = type === VARIABLE ? "variable" : "function";
  const device = await byNameOrIdentity(agent, asked);
  const { identity } = device;
  const has = await namesOn(identity);
  if (!has) return refuse(`${device.name} hasn't said yet which functions and variables it has.`);

  const descriptions = await CommandDescription.findBy({ type });
  const describe = (one: string) => closest(descriptions, type, one, device.profile_id);
  const names = type === VARIABLE ? has.variables : has.functions;
  const name = said.trim();
  if (!names.includes(name)) {
    const some = names.filter((one) => forAgents(describe(one)) !== "never").slice(0, 40);
    refuse(
      `${device.name} has no ${what} "${name}"${some.length ? `. It has: ${some.join(", ")}` : ", and none that agents can use."}`,
    );
  }
  const about = describe(name);
  const decided = forAgents(about);
  if (decided === "never") refuse(`${name} isn't for agents. A person can use it in Hyphen.`);
  if (onlySafe && decided !== "safe") {
    refuse(
      `${name} needs approval, because nobody marked it as safe. ${
        agent.may === "all" ? "Use run_function for it." : "This connection can't run it, but a person can, in Hyphen."
      }`,
    );
  }
  if (type === FUNCTION && about && !isTaken(about, value)) refuse(`${name} takes ${takes(about)}.`);

  const { id, again } = await oneAtATime(`${identity}:${type}:${name}`, async () => {
    const order = { identity, actionType: type, actionName: name, data: value };
    const before = await sameWaiting(order);
    if (before) return { id: before.id, again: true };
    if (!device.online && !wait) {
      const heard = device.heard ? `last heard ${device.heard.toISOString()}` : "never heard yet";
      refuse(
        `${device.name} is offline (${heard}), so nothing was sent. If it may also happen later, give wait_minutes: then it goes out after the next message of the device, or not at all.`,
      );
    }
    await countOrder(agent, call.rules.orders);
    const given = await giveCommand({
      ...order,
      user: agent.person.uid as any,
      until: new Date(Date.now() + (wait ? wait * MINUTE : answerTime())),
      agent: { id: agent.id, name: agent.name },
    });
    if (!given.sentCount && !wait) {
      await cancelCommand(given.id as string);
      refuse("Hyphen can't reach the device just now, so nothing was sent. Try again in a moment.");
    }
    return { id: given.id as string, again: false };
  });
  call.order = id;

  const answer = orderInWords(await outcome(id), device.name, about, agent);
  const note = [
    again && "The same order was waiting already, so it wasn't sent twice.",
    type === VARIABLE && answer.state === "sent, and nobody knows whether it worked"
      ? "The device didn't answer. latest_values may have something recent."
      : NOTES[answer.state],
  ].filter(Boolean);
  return { ...answer, ...(note.length && { note: note.join(" ") }) };
};

type Run = { device: string; function: string; value?: string; wait_minutes?: number };
type Read = { device: string; variable: string; wait_minutes?: number };

export const readVariable = (agent: Agent, { variable: name, ...asked }: Read, call: Call) =>
  give(agent, VARIABLE, { ...asked, name }, call);
export const runSafeFunction = (agent: Agent, { function: name, ...asked }: Run, call: Call) =>
  give(agent, FUNCTION, { ...asked, name }, call, true);
export const runFunction = (agent: Agent, { function: name, ...asked }: Run, call: Call) =>
  give(agent, FUNCTION, { ...asked, name }, call);
