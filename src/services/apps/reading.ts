import { In } from "@similie/ellipsies";
import { DeviceSensor, DeviceSensorSetting, Highlight } from "../../models";
import { type Found, isMaintenance, type Message } from "../fleet";
import { meaningOf, type KnownDevice } from "../flows/meaning";
import { isObject } from "../objects";
import { parse } from "../readings";

/** The device of a reading or a problem, in short. */
export type InShort = { id: string; identity: string; name: string; site: string | null };
export type Value = {
  /** The id of the highlight. */
  highlight: string;
  /** What to call it: "Soil moisture, 40 cm deep" when a device has several. */
  name: string;
  unit: string;
  /** Null when the sensor gave no reading. */
  value: number | null;
};
export type Reading = {
  id: string;
  device: InShort;
  /** When the device measured, if it says so. */
  measuredAt: string | null;
  receivedAt: string;
  /** It couldn't be sent when it was measured. */
  late: boolean;
  /** Somebody works on the device, so nobody should act on it. */
  maintenance: boolean;
  topic: string;
  values: Value[];
  /** What the device sent: JSON, or a text when it isn't. */
  content: unknown;
};

export const inShort = ({ id, identity, name, site_id }: Pick<Found, "id" | "identity" | "name" | "site_id">): InShort => ({
  id,
  identity,
  name,
  site: site_id,
});

const DAY = 24 * 60 * 60_000;
/**
 * HyphenOS writes it as "date", with its offset or in seconds. Without an
 * offset nobody knows the moment, and a clock that isn't set yet says 1970.
 */
export const measuredAt = (content: unknown, now = Date.now()): string | null => {
  const date = isObject(content) ? content.date : undefined;
  const at =
    typeof date === "number"
      ? date * (date < 1e11 ? 1000 : 1)
      : typeof date === "string" && /T.*(Z|[+-]\d\d:?\d\d)$/.test(date)
        ? Date.parse(date)
        : NaN;
  return at > Date.UTC(2015, 0) && at < now + DAY ? new Date(at).toISOString() : null;
};
export const isLate = (content: unknown) => isObject(content) && content.stale === true;

/** Without the noise that a computer adds to a sum. */
const tidy = (value: number | null) => value === null ? null : Number(value.toPrecision(10));

export type Own = KnownDevice & { found: Found };
/** What people set up about these devices, to know what their values mean. */
export const knownAbout = async (devices: Found[]) => {
  const mine = { device: In(devices.map(({ id }) => id)) };
  const [highlights, sensors, settings] = await Promise.all([
    Highlight.find({ order: { position: "ASC", name: "ASC" } }),
    devices.length ? DeviceSensor.find({ where: mine, order: { key: "ASC" } }) : [],
    devices.length ? DeviceSensorSetting.findBy(mine) : [],
  ]);
  const own = (found: Found): Own => ({
    found,
    profile: found.profile_id,
    sensors: sensors.filter(({ device }) => device === found.id),
    settings: settings.filter(({ device }) => device === found.id),
  });
  return { highlights, own };
};

/** The values of one message. `from` tells the sensors of one device apart. */
export const valuesOf = (highlights: Highlight[], own: KnownDevice, content: unknown) =>
  highlights.flatMap((one) =>
    meaningOf(one, own, content).map(({ name, value, from }) => ({
      from: `${one.id} ${from}`,
      shown: { highlight: one.id as string, name, unit: one.unit, value: tidy(value) } as Value,
    })),
  );

export const readingOf = ({ id, topic, payload, created_at }: Message, highlights: Highlight[], own: Own): Reading => {
  const content = parse(payload);
  return {
    id,
    device: inShort(own.found),
    measuredAt: measuredAt(content),
    receivedAt: created_at.toISOString(),
    late: isLate(content),
    maintenance: isMaintenance(topic),
    topic,
    values: valuesOf(highlights, own, content).map(({ shown }) => shown),
    content: content ?? payload.toString(),
  };
};
