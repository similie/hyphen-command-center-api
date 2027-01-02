import { Device } from "../models";
import { isObject } from "./check";

/**
 * Where a device says it is. It only looks when somebody asks it to with `getPosition`,
 * and repeats the answer in every heartbeat until it restarts:
 *
 *   "sys": {"gps": {"at": 1798848212, "lat": 1.234567, "lng": 2.345678, "alt": 149, "sat": 23, "hdop": 0.6}}
 */
type Said = { at: number; lat: number; lng: number; alt?: number; sat?: number; hdop?: number };

const HOUR = 60 * 60;
/** A satellite receiver without a date starts in 1980. */
const FIRST = Date.UTC(2025, 0) / 1000;

const within = (value: unknown, most: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= most;

const read = (gps: unknown): Said | undefined => {
  if (!isObject(gps)) return undefined;
  const { at, lat, lng, alt, sat, hdop } = gps;
  if (!within(lat, 90) || !within(lng, 180) || (lat === 0 && lng === 0)) return undefined;
  if (!Number.isInteger(at) || Number(at) < FIRST || Number(at) > Date.now() / 1000 + HOUR) return undefined;
  return {
    at: Number(at),
    lat,
    lng,
    ...(within(alt, 20_000) && { alt }),
    ...(within(sat, 200) && { sat }),
    ...(within(hdop, 100) && { hdop }),
  };
};

/**
 * Puts the device there on the map, once for each time it looked. So a place that
 * somebody writes down afterwards stays, whatever the next heartbeats say.
 */
export const takePosition = async (
  device: Pick<Device, "identity" | "id">,
  sys: Record<string, unknown> | null | undefined,
) => {
  const said = read(sys?.gps);
  if (!said) return;
  const [, moved] = await Device.query(
    `UPDATE "device" SET "lat" = $2, "lng" = $3, "updated_at" = now(),
            "meta" = jsonb_set(CASE jsonb_typeof("meta") WHEN 'object' THEN "meta" ELSE '{}' END, '{position}', $4::jsonb)
      WHERE "id" = $1
        AND CASE jsonb_typeof("meta"->'position'->'at') WHEN 'number' THEN ("meta"->'position'->>'at')::numeric ELSE 0 END < $5`,
    [device.id, said.lat, said.lng, JSON.stringify(said), said.at],
  );
  if (moved) await Device.forget([device]);
};
