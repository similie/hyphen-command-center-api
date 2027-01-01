import type { UUID } from "@similie/hyphen-command-server-types";
import { Device, DeviceProfile, Heartbeat, IdentityCertificates } from "../../models";
import { ownBuildValues } from "../build-settings";
import { typedBuildValues } from "../build-values";
import { isId, isObject, refuse } from "../check";
import { asBoardValue, ownAddress, ownArea, type OwnValue, valuesInScript } from "./own-part";
import { openFirmware } from "./versions";

/** What a board writes over USB. */
export type BoardFile = { address: number; name: string; data: string };

export const profileOf = async ({ profile }: Device) =>
  isId(profile) ? DeviceProfile.findOneBy({ id: profile as UUID }) : null;

/** What the last heartbeat says about the firmware that is on a board now. */
export const aboutBoard = async (identity: string): Promise<Record<string, unknown>> => {
  const last = await Heartbeat.findOne({ where: { device: identity }, order: { createdAt: "DESC" } });
  return isObject(last?.sys) ? last.sys : {};
};
/** Whether its settings are kept beside its firmware, so that it can run the finished one. */
export const checkKeepsItsOwn = async (identity: string) => {
  if ((await aboutBoard(identity)).own !== true) {
    refuse(
      "This device still has its settings inside its firmware. Give it one more build of its own with HyphenOS 0.2.0 or later, or use a cable",
    );
  }
};

/** A version for the kind of board that this profile names. */
export const firmwareFor = async (device: Device, firmware: unknown) => {
  const [found, profile] = await Promise.all([openFirmware(firmware), profileOf(device)]);
  if (!found) return refuse("There is no such firmware");
  if (profile?.firmware !== found.board) {
    return refuse("This firmware is for another kind of board than the profile of the device says");
  }
  return { ...found, profile };
};

// People had to write "\ " and "\'" before, because a build goes through a shell.
const plain = (value: unknown) =>
  typeof value === "string" ? value.replace(/\\([ '])/g, "$1") : value;
const PLACE = /\{\s*(config|device)\.([\w.]+)\s*\}/g;

/** The profile, then what this device has of its own, then what was typed now. */
const valuesFor = async (device: Device, profile: DeviceProfile, typed: unknown): Promise<OwnValue[]> => {
  const schema = profile.configSchema ?? {};
  const now = isObject(typed) ? typed : {};
  const own = await ownBuildValues(device.id as string, schema, now);
  const config: Record<string, unknown> = {
    ...profile.defConfigSchema,
    ...typedBuildValues({ ...own, ...now }, profile.defConfigSchema, schema),
  };
  const from: Record<string, object> = { config, device };
  const look = (kind: string, path: string) =>
    plain(path.split(".").reduce<any>((part, key) => part?.[key], from[kind]));
  return valuesInScript(profile.script ?? "").map(([name, text]) => {
    const value = text.replace(PLACE, (_, kind, path) => String(look(kind, path) ?? ""));
    const fits = asBoardValue(name, value);
    if (fits === undefined) return refuse(`"${value}" can't be the ${name} of a board. It needs to be a number`);
    return [name, fits];
  });
};

/**
 * Everything that a board gets over USB: the finished firmware, and beside it
 * what belongs to this one. That holds its private key, as an own build does.
 */
export const filesForBoard = async (
  firmware: unknown,
  id: unknown,
  typed?: unknown,
): Promise<{ files: BoardFile[] }> => {
  const device = isId(id) ? await Device.findOneBy({ id: id as UUID }) : null;
  if (!device) return refuse("There is no such device");
  const { parts, profile } = await firmwareFor(device, firmware);
  const certificate = await IdentityCertificates.findOneBy({ identity: device.identity });
  if (!certificate) return refuse("This device has no certificate yet");
  const values = await valuesFor(device, profile, typed);
  if (!values.some(([name, value]) => name === "broker" && value)) {
    return refuse("The script of the profile doesn't say which server the board connects to (MQTT_IOT_ENDPOINT)");
  }
  const area = ownArea([
    ["id", device.identity],
    ["ca", certificate.ca],
    ["cert", certificate.cert],
    ["key", certificate.key],
    ...values,
  ]);
  if (!area) return refuse("The settings of this device are too long");
  const table = parts.find(({ name }) => name === "partitions.bin");
  const address = table && ownAddress(table.data);
  if (!address) return refuse("This firmware has no room for the settings of a board");
  return {
    files: [...parts, { address, name: "settings", data: area }].map(({ data, ...part }) => ({
      ...part,
      data: data.toString("base64"),
    })),
  };
};
