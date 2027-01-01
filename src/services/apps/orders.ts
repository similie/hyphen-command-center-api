import { randomUUID } from "node:crypto";
import { type ExpressResponse, HttpError } from "@similie/ellipsies";
import { CommandDescription, Device, DeviceConfig } from "../../models";
import { DeviceConfigActionType, DeviceConfigEnum, type KeptOrder } from "../../models/types";
import { isTaken, takes } from "../agents/act";
import { forAgents } from "../agents/functions";
import { namesOn } from "../agents/look";
import { conflict, isId, onlyKnown, refuse } from "../check";
import { answerTime, cancelCommand, closest, giveCommand, reachesBroker } from "../commands";
import { type Asked, only, textIn } from "./asked";
import { deviceNamed } from "./read";
import { inShort, type InShort } from "./reading";
import { type App, countCall } from "./who";

/**
 * What an app can have a device do. The program makes up the id of an order,
 * so it can ask again when it didn't hear anything, and the device still gets
 * the order once. Nothing goes out late unless the program said so.
 */

export type OrderState =
  /** It goes out after the next message of the device. */
  | "waiting"
  /** It is out, and the device can still answer. */
  | "sent"
  | "answered"
  /** The device said that it didn't do it. Somebody has to have described that answer. */
  | "refused"
  /** It went out, and nobody knows whether it worked. */
  | "unanswered"
  /** The device wasn't heard in time, so it never went out. */
  | "expired"
  | "canceled";
export type Order = {
  id: string;
  device: InShort;
  kind: "function" | "variable";
  name: string;
  /** What was sent with it. Null when it is a secret by now. */
  value: string | null;
  state: OrderState;
  /** What the device answered. */
  answer: string | null;
  /** Of a variable. What a function answers says how it went. */
  unit: string | null;
  /** Why the device refused it, as somebody described it. */
  reason: string | null;
  givenAt: string;
  sentAt: string | null;
  /** While it waits: after this moment it doesn't go out any more. */
  until: string | null;
};

const { FUNCTION, VARIABLE } = DeviceConfigActionType;
const { RESOLVED, ERROR, CANCELED, EXPIRED } = DeviceConfigEnum;
const passed = (moment?: string) => !!moment && Date.parse(moment) <= Date.now();
type Stage = Pick<KeptOrder, "state" | "sentCount" | "meta">;
const stateOf = ({ state, sentCount, meta }: Stage): OrderState => {
  if (state === RESOLVED) return "answered";
  if (state === ERROR) return "refused";
  if (state === CANCELED) return "canceled";
  const late = state === EXPIRED || passed(meta.until);
  if (!sentCount) return late ? "expired" : "waiting";
  if (state !== EXPIRED && !passed(meta.answerBy)) return "sent";
  // What does no harm twice goes out again.
  return meta.repeat && !late ? "waiting" : "unanswered";
};

export const orderOf = (order: KeptOrder, device: InShort, about?: CommandDescription): Order => {
  const { id, actionType, actionName, data, value, sentAt, createdAt, meta } = order;
  const state = stateOf(order);
  const secret = meta.secret || about?.input.secret;
  return {
    id,
    device,
    kind: actionType === VARIABLE ? "variable" : "function",
    name: actionName,
    value: secret ? null : (data ?? ""),
    state,
    answer: secret ? null : value,
    unit: (actionType === VARIABLE && value !== null && about?.input.unit) || null,
    reason: meta.reason ?? null,
    givenAt: createdAt,
    sentAt,
    until: state === "waiting" ? (meta.until ?? null) : null,
  };
};

// ---------- what a program says
const LONGEST_WAIT = 25;
/** A day, in minutes. */
const LONGEST_LATER = 24 * 60;
const wholeIn = (value: unknown, name: string, least: number, most: number): number =>
  typeof value === "number" && Number.isInteger(value) && value >= least && value <= most
    ? value
    : refuse(`"${name}" is a whole number from ${least} to ${most}`);

const readBody = (given: unknown) => {
  if (!given || typeof given !== "object" || Array.isArray(given)) return refuse('Say which "function" to run, or which "variable" to ask for');
  const body = given as Asked;
  onlyKnown(body, ["id", "function", "variable", "value", "later", "wait"], "This");
  const { id = randomUUID(), value = "", later, wait = 0 } = body;
  if (!isId(id)) return refuse('"id" is a UUID that your program makes up for this order');
  const [runs, name] = body.function === undefined ? [false, body.variable] : [true, body.function];
  if ((runs && body.variable !== undefined) || typeof name !== "string" || !name.trim()) {
    return refuse('Say which "function" to run, or which "variable" to ask for');
  }
  if (typeof value !== "string" || value.length > 500) return refuse('"value" is a text such as "5", up to 500 characters');
  if (!runs && value) refuse("A variable takes no value");
  return {
    id: id.toLowerCase(),
    type: runs ? FUNCTION : VARIABLE,
    name: name.trim(),
    value,
    later: later === undefined ? undefined : wholeIn(later, "later", 1, LONGEST_LATER) * 60_000,
    wait: wholeIn(wait, "wait", 0, LONGEST_WAIT) * 1000,
  };
};

// ---------- its orders
const mine = async ({ id: app }: App, id: string) => {
  const found = isId(id) ? await DeviceConfig.findOneBy({ id: id as any }) : null;
  return found?.meta.app?.id === app ? found : null;
};
const show = async (order: DeviceConfig): Promise<Order> => {
  const [device, descriptions] = await Promise.all([
    Device.findOneBy({ identity: order.identity }),
    CommandDescription.findBy({ type: order.actionType }),
  ]);
  if (!device) throw new HttpError(404, "The device of this order isn't there any more");
  const { id, identity, name, site, profile } = device;
  const { createdAt, sentAt, value } = order as DeviceConfig & { createdAt: Date };
  const kept = { ...order, value: value ?? null, createdAt: createdAt.toISOString(), sentAt: sentAt?.toISOString() ?? null };
  const about = closest(descriptions, order.actionType, order.actionName, profile);
  const mine = inShort({ id: id as string, identity, name, site_id: (site as string | null) ?? null });
  return orderOf(kept as unknown as KeptOrder, mine, about);
};

const LOOK_EVERY = 250;
/** As it is once something came of it, or once somebody waited long enough. `states` are the ones to wait in. */
const outcome = async (id: string, wait: number, states: OrderState[], gone: AbortSignal): Promise<Order> => {
  const end = Date.now() + wait;
  for (;;) {
    const order = await DeviceConfig.findOneByOrFail({ id: id as any });
    const open = states.includes(stateOf(order as unknown as Stage));
    if (!open || Date.now() >= end || gone.aborted) return show(order);
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY));
  }
};

const noOrder = (id: string): never => {
  throw new HttpError(404, `There is no order "${id}" of this app`);
};
export const order = async (app: App, id: string, asked: Asked, gone: AbortSignal): Promise<Order> => {
  only(asked, "wait");
  const wait = wholeIn(Number(textIn(asked, "wait") ?? 0), "wait", 0, LONGEST_WAIT) * 1000;
  const found = (await mine(app, id)) ?? noOrder(id);
  return outcome(found.id as string, wait, ["waiting", "sent"], gone);
};

/** Only what can still go out. Anything else stays as it is. */
export const takeBack = async (app: App, id: string): Promise<Order> => {
  const found = (await mine(app, id)) ?? noOrder(id);
  const state = stateOf(found as unknown as Stage);
  if (state === "waiting" || (state === "sent" && found.meta.repeat)) await cancelCommand(found.id as string);
  return show(await DeviceConfig.findOneByOrFail({ id: found.id }));
};

// ---------- giving one
/** So many can wait for one device, or a program that goes round in circles floods it when it comes back. */
const MOST_WAITING = 10;
const waitingFor = async ({ id }: App, identity: string): Promise<number> => {
  const [{ waiting }] = await DeviceConfig.query(
    `SELECT count(*)::int AS "waiting" FROM "device_config"
      WHERE "identity" = $1 AND "state" = 0 AND "sent_count" = 0 AND "meta" -> 'app' ->> 'id' = $2 AND ("meta" ->> 'until')::timestamptz > now()`,
    [identity, id],
  );
  return waiting;
};
const no = (reason: string): never => {
  throw new HttpError(403, reason);
};

export const give = async (app: App, text: string, body: unknown, res: ExpressResponse, gone: AbortSignal): Promise<Order> => {
  const { id, type, name, value, later, wait } = readBody(body);
  const runs = type === FUNCTION;
  if (runs && app.may !== "run") {
    no("This app only reads. An admin can let it run functions in Command Center, under Apps.");
  }
  const device = await deviceNamed(app, text);
  const { identity } = device;
  const order = { identity, actionType: type, actionName: name, data: value };
  // With `later` the program goes on with something else while it waits.
  const states: OrderState[] = later === undefined ? ["waiting", "sent"] : ["sent"];

  /** The program asks again, because the first answer never got there. */
  const same = async () => {
    const before = await mine(app, id);
    const fits = before && Object.entries(order).every(([key, is]) => (before[key as keyof DeviceConfig] ?? "") === is);
    return fits ? outcome(id, wait, states, gone) : conflict(`The id ${id} belongs to another order. Make up a new one for each`);
  };
  if (await DeviceConfig.existsBy({ id: id as any })) return same();

  const what = runs ? "function" : "variable";
  const has = await namesOn(identity);
  if (!has) return conflict(`${device.name} hasn't said yet which functions and variables it has`);
  if (!(runs ? has.functions : has.variables).includes(name)) {
    throw new HttpError(404, `${device.name} has no ${what} "${name}"`);
  }
  const about = closest(await CommandDescription.findBy({ type }), type, name, device.profile_id);
  if (forAgents(about) === "never") no(`${name} is only for people. Somebody can use it in Command Center`);
  if (runs && about && !isTaken(about, value)) refuse(`${name} takes ${takes(about)}`);

  if (!device.online && later === undefined) {
    const heard = device.heard ? `was last heard at ${device.heard.toISOString()}` : "was never heard yet";
    conflict(`${device.name} is offline and ${heard}, so nothing was sent. With "later" it goes out after the next message of the device`);
  }
  if (later === undefined && !reachesBroker()) {
    throw new HttpError(503, "Hyphen can't reach any device right now, so nothing was sent");
  }
  if (!device.online) {
    const waiting = await waitingFor(app, identity);
    if (waiting >= MOST_WAITING) conflict(`${waiting} orders of this app wait for ${device.name} already. Take one back first`);
  }
  await countCall(app, res, "orders");

  await giveCommand({
    ...order,
    id,
    until: new Date(Date.now() + (later ?? answerTime())),
    app: { id: app.id, name: app.name },
  });
  // Another copy of Hyphen may have got the same id for something else in this moment.
  return same();
};
