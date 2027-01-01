import { EnvCrypt } from "@similie/hyphen-command-server-types";
import { Connection, Device, DeviceBuildSetting, DeviceProfile } from "../models";
import { isPassword, typedBuildValues } from "./build-values";
import { isId, isObject, refuse } from "./check";

/** What a device has of its own. A password is only said to be there. */
export type ShownSetting = {
  key: string;
  by: string;
  at: Date;
  value?: unknown;
  secret?: true;
  /** The key of this server changed since. */
  unreadable?: true;
};
export type OwnSettings = {
  /** Whether this server can protect what it keeps. */
  keeps: boolean;
  settings: ShownSetting[];
};
type Schema = Record<string, unknown>;

const TYPED = ["string", "text", "number", "boolean", "password"];
const LONGEST = 1000;
export const canKeep = () => process.env.ENV_SECRET_KEY?.length === 32;
export const CANNOT_KEEP =
  "ENV_SECRET_KEY of this Hyphen needs exactly 32 characters before settings can be kept for a device";

// The name is inside too. So a value that can't be read, or that was moved to
// another setting, is noticed instead of ending up in firmware.
const lock = (key: string, value: unknown) =>
  Connection.encrypt(JSON.stringify([key, value]));
const unlock = ({ key, value, iv }: DeviceBuildSetting): { value: unknown } | undefined => {
  try {
    const read = JSON.parse(new EnvCrypt(iv).decrypt(value));
    return Array.isArray(read) && read[0] === key ? { value: read[1] } : undefined;
  } catch {
    return undefined;
  }
};

const kindOf = (schema: Schema, key: string) =>
  Object.hasOwn(schema, key) ? String(schema[key]) : undefined;
/** Those that the profile still asks for. */
const settingsOf = async (device: string, schema: Schema) =>
  (await DeviceBuildSetting.find({ where: { device }, order: { key: "ASC" } })).filter(
    ({ key }) => TYPED.includes(kindOf(schema, key) ?? ""),
  );

/** For a build. What somebody typed for this one is `known`, and counts more. */
export const ownBuildValues = async (
  device: string,
  schema: Schema,
  known: Record<string, unknown>,
) => {
  const values: Record<string, unknown> = {};
  for (const setting of await settingsOf(device, schema)) {
    if (Object.hasOwn(known, setting.key)) continue;
    const own =
      unlock(setting) ??
      refuse(
        `The ${setting.key} kept for this device can't be read any more. Type it again, or use the one of the profile`,
      );
    values[setting.key] = own.value;
  }
  return values;
};

const find = async (id: unknown) => {
  const device = isId(id) ? await Device.findOneBy({ id: id as Device["id"] }) : null;
  if (!device) return refuse("There is no such device");
  const profile = isId(device.profile)
    ? await DeviceProfile.findOneBy({ id: device.profile as DeviceProfile["id"] })
    : null;
  return {
    id: device.id as string,
    schema: (profile?.configSchema ?? {}) as Schema,
    defaults: (profile?.defConfigSchema ?? {}) as Record<string, unknown>,
  };
};

const shown = async (device: string, schema: Schema): Promise<OwnSettings> => ({
  keeps: canKeep(),
  settings: (await settingsOf(device, schema)).map((setting) => {
    const { key, personName: by, updatedAt: at } = setting;
    const own = unlock(setting);
    const secret = setting.secret || isPassword(schema[key]);
    return {
      key,
      by,
      at,
      ...(secret && { secret }),
      ...(own ? !secret && { value: own.value } : { unreadable: true as const }),
    };
  }),
});
export const ownSettings = async (id: unknown) => {
  const { id: device, schema } = await find(id);
  return shown(device, schema);
};

/**
 * Keeps these for the next builds of a device. Nothing, or the same as in the
 * profile, goes back to the profile.
 */
export const keepSettings = async (
  id: unknown,
  values: unknown,
  person: { uid: string; name: string },
) => {
  const { id: device, schema, defaults } = await find(id);
  if (!isObject(values)) return refuse("Say which settings to keep");
  const back: string[] = [];
  const kept: Partial<DeviceBuildSetting>[] = [];
  const now = new Date();
  // Always in the same order, so that two people can't wait for each other.
  for (const [key, value] of Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (value === null || JSON.stringify(value) === JSON.stringify(defaults[key])) {
      back.push(key);
      continue;
    }
    const kind = kindOf(schema, key);
    if (!kind) return refuse(`${key} is not a setting of this profile`);
    if (!TYPED.includes(kind)) return refuse(`${key} is changed in the profile`);
    if ((kind === "boolean") !== (typeof value === "boolean")) {
      return refuse(`${key} needs to be ${kind === "boolean" ? "on or off" : "a text or a number"}`);
    }
    if (String(value).length > LONGEST) return refuse(`${key} is too long`);
    typedBuildValues({ [key]: value }, {}, schema);
    kept.push({
      device,
      key,
      ...lock(key, value),
      secret: isPassword(kind),
      person: person.uid,
      personName: person.name,
      createdAt: now,
      updatedAt: now,
    });
  }
  if (kept.length && !canKeep()) return refuse(CANNOT_KEEP);
  await DeviceBuildSetting.getRepository().manager.transaction(async (db) => {
    for (const key of back) await db.delete(DeviceBuildSetting, { device, key });
    if (!kept.length) return;
    await db
      .createQueryBuilder()
      .insert()
      .into(DeviceBuildSetting)
      .values(kept)
      .orUpdate(
        ["value", "iv", "secret", "person", "person_name", "updated_at"],
        ["device", "key"],
      )
      .execute();
  });
  return shown(device, schema);
};

/** How many devices of a profile don't use its value, by setting. */
export const ownSettingCounts = async (profile: unknown): Promise<Record<string, number>> => {
  if (!isId(profile)) return refuse("There is no such profile");
  const rows: { key: string; devices: number }[] = await DeviceBuildSetting.query(
    `SELECT "s"."key", count(*)::int AS "devices" FROM "device_build_setting" "s"
     JOIN "device" "d" ON "d"."id" = "s"."device" WHERE "d"."profile" = $1 GROUP BY 1`,
    [profile],
  );
  return Object.fromEntries(rows.map(({ key, devices }) => [key, devices]));
};
