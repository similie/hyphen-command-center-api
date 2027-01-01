import { randomUUID } from "node:crypto";
import { type DataSource, DataSourceRegistry, In, IsNull, Not } from "@similie/ellipsies";
import {
  jQueue,
  JobValue,
  QueueManager,
  type UUID,
} from "@similie/hyphen-command-server-types";
import { CommandDescription, Device, DeviceConfig, DeviceProfile } from "../models";
import {
  DeviceConfigActionType,
  DeviceConfigEnum,
  type CommandMeta,
} from "../models/types";
import { MqttClientManager } from "../mqtt";
import { reachDevices } from "./agents/rules";
import { addAnswer } from "./events";
import { withoutFirmwareKey } from "./firmware-key";
import { ServiceRunner } from "./runner";

/**
 * Commands to devices. One leaves once, or waits for the next message when the
 * device is offline. Only what is described as safe to repeat leaves again.
 * Without an answer it ends as "no answer", never as done.
 */

/** A device has this long to answer. */
export const answerTime = () => (Number(process.env.COMMAND_ANSWER_SECONDS) || 60) * 1000;
const REPEAT_FOR = 24 * 60 * 60 * 1000;
/** A device that just reported may still be busy. */
const AFTER_MESSAGE = 5000;

const { WAITING, RESOLVED, ERROR, EXPIRED, CANCELED } = DeviceConfigEnum;
type Command = DeviceConfig & { id: UUID; meta: CommandMeta };

const SEND = "send-waiting-commands";
const ANSWER = "command-without-answer";
/** Command Center listens to this one. */
const CHANGED = "processed-pending-config";
let queues: { send: jQueue; answer: jQueue; changed: jQueue } | undefined;

export const startCommands = () => {
  queues ??= {
    send: QueueManager.get.queue(SEND),
    answer: QueueManager.get.queue(ANSWER),
    changed: QueueManager.get.queue(CHANGED),
  };
  QueueManager.get.worker(SEND, (job: JobValue) => sendWaiting(job.data.identity));
  QueueManager.get.worker(ANSWER, (job: JobValue) => noAnswer(job.data));
};
const tidy = { removeOnComplete: true, removeOnFail: 1 };

const IDENTITY = "[^/]+";
const OURS = new RegExp(`/Post/(Function|Variable)/(?!Result/)${IDENTITY}/|/Config/${IDENTITY}/Time$`);
/** The same for a question to the database. */
export const FROM_US = OURS.source;
/** The broker also sends us what we sent ourselves. That isn't the device. */
export const isFromUs = (topic: string) => OURS.test(topic);

/** Whoever writes there gives a device an order, or speaks for the broker. */
export const reachesDevices = (topic: string) =>
  topic.startsWith("$") ||
  ServiceRunner.getSubscriptionsBase().some((base) =>
    ["Config", "Post/Function", "Post/Variable"].some((place) =>
      `${topic}/`.startsWith(`${base}/${place}/`),
    ),
  );

// ---------- what a command means
const matches = (pattern: string, name: string) =>
  pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;

/** The closest description: for this profile first, then the most exact name. */
export const closest = (
  all: CommandDescription[],
  type: string,
  name: string,
  profile?: string | null,
): CommandDescription | undefined => {
  const weight = (d: CommandDescription) =>
    (d.profile ? 100_000 : 0) + (d.name.endsWith("*") ? d.name.length : 10_000);
  return all
    .filter((d) => d.type === type && (!d.profile || d.profile === profile) && matches(d.name, name))
    .sort((a, b) => weight(b) - weight(a))[0];
};
export const describe = async (type: string, name: string, profile?: string) =>
  closest(
    await CommandDescription.find({
      where: [{ type, profile: IsNull() }, ...(profile ? [{ type, profile }] : [])],
    }),
    type,
    name,
    profile,
  );

export const accepts = ({ input }: CommandDescription, data: string) => {
  if (input.kind === "choice") return input.choices!.some((c) => c.value === data.trim());
  if (input.kind !== "number") return true;
  const value = Number(data);
  return (
    data.trim() !== "" &&
    value >= (input.min ?? -Infinity) &&
    value <= (input.max ?? Infinity) &&
    (!input.whole || Number.isInteger(value))
  );
};

/** A function often answers with the value it was given, even if that is -1. */
const judge = (description: CommandDescription | undefined, data: string, answer: string) => {
  const refusal = description?.refusals.find((r) => r.answer === answer);
  if (!refusal || (answer === data.trim() && accepts(description!, data))) {
    return { state: RESOLVED };
  }
  return { state: ERROR, reason: refusal.reason };
};

// ---------- telling Command Center
const shown = (command: Command) => ({
  ...command,
  data: command.meta.secret ? null : command.data && withoutFirmwareKey(command.data),
});
const find = (id: string) => DeviceConfig.findOneBy({ id: id as UUID }) as Promise<Command | null>;
const tell = async (id: string) => {
  const command = await find(id);
  if (command) await queues?.changed.add(CHANGED, shown(command), tidy);
  return command;
};

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;
/** Ends a command, only while it is in one of these states. An app hears of it in any case, or it didn't happen. */
const change = async (
  { id, meta: { app } }: Command,
  from: DeviceConfigEnum[],
  values: Partial<DeviceConfig> & { state: DeviceConfigEnum },
) => {
  const changed = await database().transaction(async (db) => {
    const { affected } = await db.update(DeviceConfig, { id, state: In(from) }, values as object);
    if (affected && app) await addAnswer(db, await db.findOneByOrFail(DeviceConfig, { id }), app.id);
    return !!affected;
  });
  return changed ? tell(id) : null;
};
/** What is over doesn't need its password any more. */
const over = ({ meta }: Command) => (meta.secret ? { data: null } : {});

// ---------- sending
const passed = (moment?: string) => !!moment && Date.parse(moment) <= Date.now();

export const reachesBroker = () => {
  const client = MqttClientManager.getClient();
  return !!client && client.connected !== false;
};
const publish = async (command: Command) => {
  const client = MqttClientManager.getClient();
  // It would keep the order and send it later, whatever happens in between.
  if (!client || !reachesBroker()) throw new Error("No connection to the broker");
  const { actionType, identity, actionName, id, data } = command;
  // A device listens to one of these.
  for (const base of ServiceRunner.getSubscriptionsBase()) {
    await client.publish(
      `${base}/Post/${actionType}/${identity}/${actionName}/${id}`,
      data ?? "",
    );
  }
};

const send = async (command: Command) => {
  const { id, sentCount, sentAt, meta } = command;
  // Somebody may have stopped them since it was given.
  if (meta.agent && !(await reachDevices())) {
    await change(command, [WAITING], { state: CANCELED });
    return;
  }
  const now = Date.now();
  const sending: CommandMeta = {
    ...meta,
    answerBy: new Date(now + answerTime()).toISOString(),
    ...(meta.repeat && !meta.until && { until: new Date(now + REPEAT_FOR).toISOString() }),
  };
  // Only one can take it, however many messages come in at once.
  const mine = await DeviceConfig.update(
    { id, state: WAITING, sentCount },
    { sentCount: sentCount + 1, sentAt: new Date(now), meta: sending as object },
  );
  if (!mine.affected) return;
  try {
    await publish(command);
  } catch (error) {
    console.error("Could not send a command:", (error as Error).message);
    await DeviceConfig.update({ id }, { sentCount, sentAt, meta: meta as object });
    return;
  }
  await queues?.answer.add(
    ANSWER,
    { id, sentCount: sentCount + 1 },
    { ...tidy, delay: answerTime() },
  );
  await tell(id);
};

const noAnswer = async ({ id, sentCount }: { id: string; sentCount: number }) => {
  const command = await find(id);
  if (!command || command.sentCount !== sentCount) return;
  if (command.meta.repeat && !passed(command.meta.until)) return;
  await change(command, [WAITING], { state: EXPIRED, ...over(command) });
};

const waitingFor = (identity: string) =>
  DeviceConfig.find({
    where: { identity, state: WAITING },
    order: { createdAt: "ASC" },
  }) as Promise<Command[]>;
const isDue = ({ sentCount, meta }: Command) =>
  !sentCount || (!!meta.repeat && passed(meta.answerBy));

const sendWaiting = async (identity: string) => {
  for (const command of await waitingFor(identity)) {
    if (isDue(command) && !passed(command.meta.until)) await send(command);
  }
};

/** After every message of a device: now it listens. */
export const deviceSpoke = async (identity: string) => {
  const commands = await waitingFor(identity);
  for (const command of commands.filter(({ meta }) => passed(meta.until))) {
    await change(command, [WAITING], { state: EXPIRED, ...over(command) });
  }
  if (commands.some((command) => isDue(command) && !passed(command.meta.until))) {
    await queues?.send.add(SEND, { identity }, { ...tidy, delay: AFTER_MESSAGE });
  }
};

/**
 * Every minute. An app waits for what came of its order, also when the device
 * stays silent. People see on the page that it is too late.
 */
export const endLateOrders = async () => {
  const late = (await DeviceConfig.createQueryBuilder("c")
    .where(`"c"."state" = :state AND "c"."meta" -> 'app' IS NOT NULL`, { state: WAITING })
    .andWhere(`("c"."meta" ->> 'until')::timestamptz <= now()`)
    .andWhere(`("c"."sent_count" = 0 OR ("c"."meta" ->> 'answerBy')::timestamptz <= now())`)
    .getMany()) as Command[];
  for (const command of late) await change(command, [WAITING], { state: EXPIRED, ...over(command) });
};

// ---------- giving one
const isOnline = async ({ lastTouched, profile }: Device) => {
  if (!lastTouched) return false;
  const found = profile && (await DeviceProfile.findOneBy({ id: profile as UUID }));
  const minutes = (found && found.offline) || 15;
  return Date.now() - new Date(lastTouched).getTime() < minutes * 60_000;
};

export type NewCommand = Pick<DeviceConfig, "identity" | "actionName"> &
  Partial<Pick<DeviceConfig, "actionType" | "data" | "user" | "noNullify">> & {
    /** For the next message, even when the device is online now. */
    wait?: boolean;
    until?: Date;
    /** Nobody but the device sees it, whatever its description says. */
    secret?: boolean;
    agent?: CommandMeta["agent"];
    app?: CommandMeta["app"];
    /** Made up by whoever gives it. When there is one with this id already, nothing happens. */
    id?: string;
  };

export const giveCommand = async (order: NewCommand): Promise<DeviceConfig> => {
  const { identity, actionName, user, noNullify, wait, until, agent, app } = order;
  const actionType = order.actionType || DeviceConfigActionType.FUNCTION;
  const device = await Device.findOneBy({ identity });
  const description = await describe(actionType, actionName, device?.profile);
  const meta: CommandMeta = {
    // Reading something twice does no harm.
    repeat: description?.repeat || actionType === DeviceConfigActionType.VARIABLE,
    ...((order.secret || description?.input.secret) && { secret: true }),
    ...(until && { until: until.toISOString() }),
    ...(agent && { agent }),
    ...(app && { app }),
  };
  const id = (order.id?.toLowerCase() ?? randomUUID()) as UUID;
  const now = new Date();
  const values = {
    id,
    createdAt: now,
    updatedAt: now,
    identity,
    actionName,
    actionType,
    user,
    noNullify: !!noNullify,
    data: order.data === undefined || order.data === null ? "" : String(order.data),
    state: WAITING,
    topic: DeviceConfig.getConfigTopic(
      { identity, actionName, actionType },
      ServiceRunner.getSubscriptionsBase()[0],
    ),
    meta,
  };
  const { raw } = await DeviceConfig.createQueryBuilder().insert().values(values as object).orIgnore().returning("id").execute();
  const command = (await find(id))!;
  if (raw.length) {
    if (meta.repeat) {
      // An older value must not come back after this one.
      const same = { identity, actionName, actionType, state: WAITING, id: Not(id) };
      for (const older of (await DeviceConfig.findBy(same)) as Command[]) {
        await change(older, [WAITING], { state: CANCELED, ...over(older) });
      }
    }
    if (!wait && device && (await isOnline(device))) await send(command);
  }
  return DeviceConfig.create(shown((await find(id))!) as DeviceConfig);
};

/** It can only be stopped before it leaves. A later answer still counts. */
export const cancelCommand = async (id: string) => {
  const command = await find(id);
  if (!command) return null;
  await change(command, [WAITING, EXPIRED], { state: CANCELED, ...over(command) });
  return DeviceConfig.create(shown((await find(id))!) as DeviceConfig);
};

/** The same order, when it can still go out or be answered. */
export const sameWaiting = async ({ identity, actionType, actionName, data }: NewCommand) =>
  (await waitingFor(identity)).find(
    ({ sentCount, meta, ...order }) =>
      order.actionType === actionType &&
      order.actionName === actionName &&
      (order.data ?? "") === (data ?? "") &&
      !passed(meta.until) &&
      (!sentCount || meta.repeat || !passed(meta.answerBy)),
  );

/** Cancels what agents gave and what can still go out. Of one connection, or of all. Or what one app gave. */
export const keepBack = async (only: { agent?: string; person?: string; app?: string } = {}) => {
  const waiting = (await DeviceConfig.createQueryBuilder("c")
    .where(`"c"."state" = :state`, { state: WAITING })
    .andWhere(only.app ? `"c"."meta" -> 'app' ->> 'id' = :app` : `"c"."meta" -> 'agent' IS NOT NULL`, only)
    .andWhere(`("c"."sent_count" = 0 OR ("c"."meta" ->> 'repeat')::boolean)`)
    .andWhere(only.agent ? `"c"."meta" -> 'agent' ->> 'id' = :agent` : "true", only)
    .andWhere(only.person ? `"c"."user" = :person` : "true", only)
    .getMany()) as Command[];
  let canceled = 0;
  for (const command of waiting) {
    if (await change(command, [WAITING], { state: CANCELED })) canceled++;
  }
  return canceled;
};

// ---------- its answer
const isId = (value: unknown): value is UUID =>
  typeof value === "string" && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);

/** Returns the command when this message is the answer to one. */
export const takeAnswer = async (message: string, device: Device) => {
  const answer = JSON.parse(message) as { id?: string; request?: string; value?: unknown };
  if (answer.id !== device.identity || !isId(answer.request)) return null;
  const command = await find(answer.request);
  if (!command || command.identity !== device.identity || !command.sentCount) return null;
  const value = String(answer.value ?? "");
  const { profile } = (await Device.findOneBy({ identity: device.identity })) ?? device;
  const description = await describe(command.actionType, command.actionName, profile);
  const { state, reason } = judge(description, command.data ?? "", value);
  // Late is still an answer.
  return change(command, [WAITING, EXPIRED, CANCELED], {
    state,
    value,
    meta: { ...command.meta, described: !!description, reason } as object,
    ...over(command),
  });
};

/** What people and other systems may see of an order that we hear back. */
export const withoutSecretValue = async (topic: string, message: string) => {
  const id = topic.split("/").pop();
  const command = isFromUs(topic) && isId(id) ? await find(id) : null;
  return command?.meta.secret ? "[hidden]" : message;
};
