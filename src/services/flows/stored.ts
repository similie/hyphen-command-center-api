import { Device, DeviceSensor } from "../../models";
import type { FlowStart, StoredMessage } from "../../models/types";
import { FROM_US, isFromUs } from "../commands";
import { mqttTopicMatch, topicRule } from "../forwarder";
import { isReading, NOT_READINGS } from "../readings";
import { db } from "./line";

/** The messages of devices, as Hyphen keeps them, and which of them a flow takes. */

/** The device says that nobody should act on what it measures now. */
const MAINTENANCE = "/Post/Maintain";

export const contentOf = (message: string): unknown => {
  try {
    return JSON.parse(message);
  } catch {
    return message;
  }
};

/** Whether a message goes into a flow. `newestFor` and `past.ts` ask the database the same. */
export const isFor = ({ from, topics }: FlowStart, device: Device, topic: string, sensors: string[]) => {
  const right = topics.length
    ? topics.some((pattern) => mqttTopicMatch(topic, pattern))
    : isReading(topic) && !topic.includes(MAINTENANCE);
  if (!right || isFromUs(topic)) return false;
  switch (from.kind) {
    case "everything":
      return true;
    case "site":
      return !!device.site && device.site === from.id;
    case "profile":
      return !!device.profile && String(device.profile) === from.id;
    case "device":
      return device.id === from.id;
    case "sensor":
      return sensors.includes(from.id!);
    case "connection":
      // Only what another system answers, see `arrived` in work.ts.
      return false;
  }
};
export const sensorsOf = async (device: Device) =>
  (await DeviceSensor.findBy({ device: device.id as string })).map(({ sensor }) => sensor as string);

/** The devices that a flow listens to. */
export const devicesFor = async ({ from: { kind, id } }: FlowStart): Promise<Device[]> => {
  if (kind === "everything") return Device.find();
  if (!id || kind === "connection") return [];
  if (kind !== "sensor") return Device.findBy({ [kind === "device" ? "id" : kind]: id });
  const having = new Set((await DeviceSensor.findBy({ sensor: id })).map(({ device }) => device as string));
  return (await Device.find()).filter((device) => having.has(device.id as string));
};

/** The same as `isFor` says about the topic. It needs two places for values, from `first` on. */
export const rightTopic = ({ topics }: FlowStart, first: number) => ({
  sql: `"s"."topic" !~ $${first} AND "s"."topic" ${topics.length ? `~ ANY($${first + 1}::text[])` : `NOT LIKE ALL($${first + 1}::text[])`}`,
  values: [FROM_US, topics.length ? topics.map(topicRule) : [...NOT_READINGS, `%${MAINTENANCE}%`]],
});

type Row = { id: string; device: string; topic: string; payload: Buffer; created_at: Date };
const DAYS = 30;
/** The newest messages that a flow like this would get, in the 30 days before `before`. */
export const newestFor = async (
  start: FlowStart,
  { before = new Date(), most, device }: { before?: Date; most: number; device?: string },
): Promise<StoredMessage[]> => {
  const devices = (await devicesFor(start)).filter(({ id }) => !device || id === device);
  if (!devices.length) return [];
  const topic = rightTopic(start, 4);
  const rows: Row[] = await db().query(
    `SELECT "last".*
       FROM unnest($1::varchar[]) AS "asked"("identity"),
            LATERAL (
              SELECT "s"."id", "s"."device", "s"."topic", "s"."payload", "s"."created_at"
                FROM "device_streams" "s"
               WHERE "s"."device" = "asked"."identity"
                 AND "s"."created_at" < $2 AND "s"."created_at" > $2::timestamptz - interval '${DAYS} days'
                 AND ${topic.sql}
               ORDER BY "s"."created_at" DESC
               LIMIT $3
            ) AS "last"
      ORDER BY "last"."created_at" DESC
      LIMIT $3`,
    [devices.map(({ identity }) => identity), before, most, ...topic.values],
  );
  const byIdentity = new Map(devices.map((one) => [one.identity, one]));
  return rows.map((row) => asMessage(row, byIdentity.get(row.device)!));
};

const asMessage = (row: Row, { id, name, identity }: Device): StoredMessage => ({
  id: row.id,
  device: { id: id as string, name: name ?? null, identity },
  topic: row.topic,
  receivedAt: row.created_at,
  content: contentOf(row.payload.toString()),
});

export const storedMessage = async (id: string): Promise<StoredMessage | undefined> => {
  const [row]: Row[] = await db().query(
    `SELECT "id", "device", "topic", "payload", "created_at" FROM "device_streams" WHERE "id" = $1`,
    [id],
  );
  const device = row && (await Device.findOneBy({ identity: row.device }));
  return device ? asMessage(row, device) : undefined;
};
/** Only what the device said. */
export const storedContent = async (id: string): Promise<{ content: unknown } | undefined> => {
  const [row]: Pick<Row, "payload">[] = await db().query(`SELECT "payload" FROM "device_streams" WHERE "id" = $1`, [id]);
  return row && { content: contentOf(row.payload.toString()) };
};
