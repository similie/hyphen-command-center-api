import { DataSourceRegistry, In, NotFoundError } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import { Device, DeviceSensor, Highlight } from "../models";
import { isId, refuse } from "./check";
import { FROM_US } from "./commands";
import { NOT_READINGS, parse } from "./readings";

const MINUTE = 60_000;
const STEP = 30 * MINUTE;
const STEPS = 48;

/** The last 24 hours of the fleet, at every half hour. The last one is now. */
export type Replay<T> = {
  moments: number[];
  /** By the id of the device, one for each moment. */
  devices: Record<string, (T | null)[]>;
};
export type Measured = {
  /** Seconds since the device sent it. */
  ago: number;
  values: Record<string, unknown>;
};

const lastDay = () => {
  const now = Date.now();
  return Array.from({ length: STEPS + 1 }, (_, i) => now - (STEPS - i) * STEP);
};
const seconds = (from: Date, to: number) =>
  Math.max(0, Math.round((to - +from) / 1000));

/** For each device and moment, the last message before it that counts. */
const lastBefore = async <T>(
  devices: Pick<Device, "id" | "identity">[],
  moments: number[],
  columns: string,
  counts: string,
  values: unknown[],
  read: (row: { created_at: Date } & Record<string, any>, at: number) => T,
): Promise<Replay<T>["devices"]> => {
  const rows: { device: string; place: number; created_at: Date }[] =
    await DataSourceRegistry.getInstance().dataSource.query(
      `SELECT "asked"."identity" AS "device", "moment"."place"::int - 1 AS "place", "last".*
         FROM unnest($1::varchar[]) AS "asked"("identity")
        CROSS JOIN unnest($2::timestamptz[]) WITH ORDINALITY AS "moment"("at", "place")
        CROSS JOIN LATERAL (
          SELECT ${columns}
            FROM "device_streams"
           WHERE "device" = "asked"."identity"
             AND "created_at" <= "moment"."at"
             AND ${counts}
           ORDER BY "created_at" DESC
           LIMIT 1
        ) AS "last"`,
      [
        devices.map(({ identity }) => identity),
        moments.map((at) => new Date(at)),
        ...values,
      ],
    );
  const found = new Map(
    devices.map(({ identity }) => [
      identity,
      moments.map((): T | null => null),
    ]),
  );
  for (const row of rows) {
    found.get(row.device)![row.place] = read(row, moments[row.place]);
  }
  return Object.fromEntries(
    devices.map(({ id, identity }) => [id as string, found.get(identity)!]),
  );
};

export const heardLastDay = async (): Promise<Replay<number>> => {
  const moments = lastDay();
  const devices = await Device.find({ select: { id: true, identity: true } });
  return {
    moments,
    devices: await lastBefore(
      devices,
      moments,
      `"created_at"`,
      `"topic" !~ $3`,
      [FROM_US],
      (row, at) => seconds(row.created_at, at),
    ),
  };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object";

/** Command Center names the values of a message in the same way. */
const flatten = (value: Record<string, unknown>, path = ""): [string, unknown][] =>
  Object.entries(value).flatMap(([key, item]): [string, unknown][] =>
    isObject(item) ? flatten(item, `${path}${key}.`) : [[path + key, item]],
  );
export const valuesIn = (content: Record<string, unknown>) => {
  const groups = Object.entries(content).filter(
    ([key, value]) =>
      /^payload(-\d+)?$/.test(key) && isObject(value) && !Array.isArray(value),
  );
  return groups.length
    ? groups.flatMap(([, value]) => flatten(value as Record<string, unknown>))
    : flatten(content);
};

export const measuredLastDay = async (
  id: unknown,
): Promise<Replay<Measured>> => {
  if (!isId(id)) return refuse("Say which highlight");
  const highlight = await Highlight.findOneBy({ id: id as UUID });
  if (!highlight) throw new NotFoundError("Highlight not found");
  const moments = lastDay();
  const { sources } = highlight;
  const profiles = sources.flatMap(({ profile }) => profile ?? []);
  const sensors = sources.flatMap(({ sensor }) => sensor ?? []);
  const having = sensors.length
    ? await DeviceSensor.findBy({ sensor: In(sensors) })
    : [];
  const devices = await Device.find({
    select: { id: true, identity: true },
    where: [
      { profile: In(profiles as UUID[]) },
      { id: In(having.map(({ device }) => device as UUID)) },
    ],
  });
  const keys = sources.map(({ key }) => key);
  // Two of the same sensor send "vwc_0" and "vwc_1".
  const mine = (name: string) =>
    keys.some(
      (key) =>
        name === key ||
        (name.startsWith(`${key}_`) && /^\d+$/.test(name.slice(key.length + 1))),
    );
  const found = await lastBefore(
    devices,
    moments,
    `"created_at", "payload"`,
    // Nobody shows a value that is older than a day.
    `"created_at" > "moment"."at" - interval '1 day'
     AND "topic" NOT LIKE ALL($3)
     AND EXISTS (SELECT 1 FROM unnest($4::bytea[]) AS "word" WHERE position("word" IN "payload") > 0)`,
    [
      [...NOT_READINGS, "%/Post/Maintain%"],
      keys.map((key) => Buffer.from(`"${key.split(".").pop()}`)),
    ],
    (row, at): Measured => ({
      ago: seconds(row.created_at, at),
      values: Object.fromEntries(
        valuesIn(parse(row.payload) ?? {}).filter(([name]) => mine(name)),
      ),
    }),
  );
  return { moments, devices: found };
};
