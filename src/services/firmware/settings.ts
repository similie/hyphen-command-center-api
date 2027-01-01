import { randomUUID } from "node:crypto";
import { EnvCrypt, RedisCache } from "@similie/hyphen-command-server-types";
import { Connection, Device, DeviceBuildSetting, type DeviceConfig } from "../../models";
import { DeviceConfigActionType, type VisitChange } from "../../models/types";
import { canKeep, CANNOT_KEEP, keepSettings } from "../build-settings";
import { typedBuildValues } from "../build-values";
import { isObject, refuse } from "../check";
import { giveCommand } from "../commands";
import { createSignedPayload } from "../secret";
import { aboutBoard, checkKeepsItsOwn, profileOf } from "./board";
import { asBoardValue, settingsOverTheAir } from "./own-part";

/**
 * Other settings for one device, such as the WiFi of its site, without new
 * firmware. It tries them and goes back when they don't work. Only when it says
 * that it kept them, they also count for the next time somebody flashes it.
 */
type Person = { uid: string; name: string };
type Waiting = { device: string; values: Record<string, unknown>; person: Person };

const DAY = 24 * 60 * 60;
/** So long a device that is offline can still get the order. */
const WAITS = DAY;
/** And then it has half an hour to try, and maybe longer to be heard. */
const REMEMBERED = 3 * DAY;
/** A message to a device has room for 2048 bytes, with its address. */
const MOST = 1800;

const keyOf = (order: string) => `new-settings:${order}`;

/** The board refuses the same. Here people hear it before the order is on its way. */
const problemOf = (name: string, value: string | undefined) => {
  if (value === undefined) return "needs to be a whole number, or on or off";
  const bytes = Buffer.byteLength(value);
  if (name === "wifi_ssid") return bytes < 1 || bytes > 32 ? "needs 1 to 32 characters" : "";
  if (name.endsWith("_pass")) return bytes < 8 || bytes > 64 ? "needs 8 to 64 characters" : "";
  if (name === "apn") return bytes < 1 || bytes > 99 ? "needs 1 to 99 characters" : "";
  if (name === "connection") return Number(value) > 3 ? "needs to be 0 to 3" : "";
  if (name.endsWith("_port")) return Number(value) > 65535 ? "is no port" : "";
  if (name === "ap" || name === "wss_insecure") return Number(value) > 1 ? "needs to be on or off" : "";
  return bytes > 200 ? "is too long" : "";
};

const plain = (value: unknown) =>
  typeof value === "string" ? value.replace(/\\([ '])/g, "$1") : value;

const find = async (identity: unknown) => {
  const device = typeof identity === "string" && identity ? await Device.findOneBy({ identity }) : null;
  return device ?? refuse("There is no such device");
};

/** Which settings of its profile a device can try, and what each of them is for the board. */
export const settingsToTry = async (identity: unknown): Promise<Record<string, string>> => {
  const profile = await profileOf(await find(identity));
  return settingsOverTheAir(profile?.script ?? "");
};

/** `values` are settings of the profile. Nothing goes back to what the profile says. */
export const tryNewSettings = async (
  { deviceId, values }: { deviceId?: unknown; values?: unknown },
  person: Person,
): Promise<DeviceConfig> => {
  const device = await find(deviceId);
  if (!isObject(values) || !Object.keys(values).length) return refuse("Say which settings to change");
  if (!canKeep()) return refuse(CANNOT_KEEP);
  const profile = await profileOf(device);
  const possible = settingsOverTheAir(profile?.script ?? "");
  const schema = profile?.configSchema ?? {};
  const forBoard: Record<string, string> = {};
  for (const [key, typed] of Object.entries(values)) {
    if (!Object.hasOwn(possible, key)) return refuse(`${key} can't change over the air`);
    if (typed !== null) typedBuildValues({ [key]: typed }, {}, schema);
    const name = possible[key];
    const value = asBoardValue(name, plain(typed ?? profile!.defConfigSchema?.[key]));
    const problem = problemOf(name, value);
    if (problem) return refuse(`${key} ${problem}`);
    forBoard[name] = value!;
  }
  await checkKeepsItsOwn(device.identity);

  const order = randomUUID();
  const signed = await createSignedPayload({ order, device: device.identity, values: forBoard }, device.identity);
  const data = JSON.stringify(signed);
  if (Buffer.byteLength(data) > MOST) return refuse("These are too many settings at once");
  const waiting: Waiting = { device: device.identity, values, person: { uid: person.uid, name: person.name } };
  await RedisCache.set(keyOf(order), Connection.encrypt(JSON.stringify(waiting)), REMEMBERED);
  return giveCommand({
    id: order,
    identity: device.identity,
    user: person.uid as DeviceConfig["user"],
    actionName: "changeSettings",
    actionType: DeviceConfigActionType.FUNCTION,
    noNullify: true,
    data,
    secret: true,
    until: new Date(Date.now() + WAITS * 1000),
  });
};

const OUTCOME = /^([\da-f-]{36}) (kept|back)\b/;
/** What a heartbeat says about the last settings, such as "<order> kept". Every one says it again. */
export const settingsTried = async (device: Pick<Device, "identity" | "id">, said: unknown) => {
  const [, order, how] = OUTCOME.exec(String(said ?? "")) ?? [];
  if (!order) return;
  const locked = await RedisCache.get<{ value: string; iv: string }>(keyOf(order));
  if (!locked) return;
  const waiting = JSON.parse(new EnvCrypt(locked.iv).decrypt(locked.value)) as Waiting;
  if (waiting.device !== device.identity) return;
  if (how === "kept") await keepSettings(device.id, waiting.values, waiting.person);
  await RedisCache.del(keyOf(order));
};

// ---------- an APN that somebody set with the app
type OnTheSpot = { key: string; value: string; person: Person; at: number };
/** A device can be out of reach for a while after a visit. */
const AFTER_A_VISIT = 30 * DAY;
const spotOf = (identity: string) => `apn-on-the-spot:${identity}`;

/**
 * What a heartbeat says about the APN. Only when the device kept the one of the visit, it
 * also counts for the next time somebody flashes it. One that the device went back from
 * never does. On WiFi it keeps an APN without having tried it, as it does with an order.
 */
export const apnInUse = async (
  device: Pick<Device, "identity" | "id">,
  sys: Record<string, unknown> | null | undefined,
) => {
  if (typeof sys?.apn !== "string" || String(sys.set ?? "").endsWith(" trial")) return;
  const waiting = await RedisCache.get<OnTheSpot>(spotOf(device.identity));
  if (!waiting || waiting.value !== sys.apn) return;
  const { key, value, person, at } = waiting;
  const now = await DeviceBuildSetting.findOneBy({ device: device.id as DeviceBuildSetting["device"], key });
  // Somebody may have set another one here since, for the next flash.
  if (!now || now.updatedAt.getTime() <= at) await keepSettings(device.id, { [key]: value }, person);
  await RedisCache.del(spotOf(device.identity));
};

/** After a visit that set an APN. The device may have said already that it works. */
export const apnSetOnTheSpot = async (
  device: Device,
  { changes, endedAt }: { changes: VisitChange[]; endedAt: Date },
  { uid, name }: Person,
) => {
  // Only the last one that the device took: 1 is its yes.
  const value = changes
    .flatMap((change) =>
      change.kind === "call" && change.name === "setApn" && change.answer?.trim() === "1"
        ? [change.value?.trim()]
        : [],
    )
    .pop();
  if (!value || !canKeep()) return;
  const profile = await profileOf(device);
  const [key] =
    Object.entries(settingsOverTheAir(profile?.script ?? "")).find(([, board]) => board === "apn") ?? [];
  // The profile has its APN as a fixed text, so a device can't have its own.
  if (!key) return;
  const waiting: OnTheSpot = { key, value, person: { uid, name }, at: endedAt.getTime() };
  await RedisCache.set(spotOf(device.identity), waiting, AFTER_A_VISIT);
  await apnInUse(device, await aboutBoard(device.identity));
};
