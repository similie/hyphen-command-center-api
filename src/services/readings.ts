import {
  DataSourceRegistry,
  In,
  NotFoundError,
  type FindOptionsWhere,
} from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import { Device, DeviceSensor, DeviceSensorSetting } from "../models";
import { FROM_PROFILE } from "../models/device-sensor-setting";
import type { SettingOverrides } from "../models/types";
import { checkNickname, checkOverrides, isId, refuse } from "./check";

export type LatestReading = {
  device: Pick<
    Device,
    "id" | "name" | "identity" | "profile" | "site" | "lat" | "lng" | "lastTouched" | "meta"
  >;
  sensors: { key: string; sensor: string }[];
  settings: { key: string; nickname: string | null; overrides: SettingOverrides }[];
  /** `content` is empty when the message isn't JSON. */
  message: { topic: string; receivedAt: Date; content: object | null } | null;
};

/** Messages about the device itself. Commands can also hold passwords. */
const NOT_READINGS = [
  "%/Post/Function/%",
  "%/Post/Variable/%",
  "%/Post/Register%",
  "%/Post/Heartbeat%",
  "%/Post/Maintain%",
  "%/Config/%",
  "%/Get/Devices%",
];

const parse = (payload: Buffer) => {
  try {
    const value = JSON.parse(payload.toString());
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
};

const newest = async (identities: string[]) => {
  const rows: { device: string; topic: string; payload: Buffer; created_at: Date }[] =
    await DataSourceRegistry.getInstance().dataSource.query(
      `SELECT "last".*
         FROM unnest($1::varchar[]) AS "asked"("identity"),
              LATERAL (
                SELECT "device", "topic", "payload", "created_at"
                  FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                 ORDER BY "created_at" DESC
                 LIMIT 1
              ) AS "last"`,
      [identities, NOT_READINGS],
    );
  return new Map(rows.map((row) => [row.device, row]));
};

export const latestReadings = async (
  asked: Record<string, unknown>,
): Promise<LatestReading[]> => {
  const { site, profile, sensor, device } = asked;
  for (const id of [site, profile, sensor, device]) {
    if (id !== undefined && !isId(id)) refuse("That isn't an id");
  }
  const having = sensor
    ? await DeviceSensor.findBy({ sensor: sensor as string })
    : undefined;
  const devices = await Device.find({
    where: {
      ...(site && { site: site as string }),
      ...(profile && { profile: profile as string }),
      ...(device && { id: device as string }),
    } as FindOptionsWhere<Device>,
    order: { name: "ASC" },
  }).then((all) =>
    having ? all.filter(({ id }) => having.some((s) => s.device === id)) : all,
  );
  if (!devices.length) return [];
  const mine = { device: In(devices.map(({ id }) => id as string)) };
  const [sensors, settings, messages] = await Promise.all([
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
    newest(devices.map(({ identity }) => identity)),
  ]);
  return devices.map((found) => {
    const { id, name, identity, profile, site, lat, lng, lastTouched, meta } = found;
    const message = messages.get(identity);
    return {
      device: { id, name, identity, profile, site, lat, lng, lastTouched, meta },
      sensors: sensors
        .filter((s) => s.device === id)
        .map(({ key, sensor }) => ({ key, sensor })),
      settings: settings
        .filter((s) => s.device === id)
        .map(({ key, nickname, overrides }) => ({ key, nickname: nickname ?? null, overrides })),
      message: message
        ? {
            topic: message.topic,
            receivedAt: message.created_at,
            content: parse(message.payload),
          }
        : null,
    };
  });
};

export const saveSensorSetting = async (body: Record<string, unknown>) => {
  const { deviceId, key } = body ?? {};
  const device = isId(deviceId) && (await Device.findOneBy({ id: deviceId as UUID }));
  if (!device) throw new NotFoundError("Device not found");
  if (typeof key !== "string") return refuse("Say which sensor this is for");

  const id = device.id as string;
  const row =
    key === FROM_PROFILE ? null : await DeviceSensor.findOneBy({ device: id, key });
  const source = row?.sensor ?? (key === FROM_PROFILE ? device.profile : undefined);
  if (!source) return refuse("This device has no such sensor");

  const nickname = checkNickname(body.nickname);
  const overrides = await checkOverrides(
    body.overrides ?? {},
    row ? "sensor" : "profile",
    source,
  );
  const current = await DeviceSensorSetting.findOneBy({ device: id, key });
  if (!nickname && !Object.keys(overrides).length) {
    await current?.remove();
  } else {
    await DeviceSensorSetting.create({
      ...(current ?? {}),
      device: id,
      key,
      nickname,
      overrides,
    }).save();
  }
  return { device: id, key, nickname, overrides };
};
