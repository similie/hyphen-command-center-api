import { Device } from "../models";
import { isObject } from "./check";

/**
 * Where a device says it is. It only looks when somebody asks it to with `getPosition`,
 * and repeats the answer in every heartbeat until it restarts:
 *
 *   "sys": {"gps": {"at": 1798848212, "lat": 1.234567, "lng": 2.345678, "alt": 149, "sat": 23, "hdop": 0.6}}
 *
 * `alt` is its elevation in metres above the sea.
 */
type Said = { at: number; lat: number; lng: number; alt?: number; sat?: number; hdop?: number };

/**
 * An elevation from fewer satellites than this is not kept. Indoors, with 5 to 15 of them, one device
 * said 111 and 164 metres at the same spot, and called both good.
 */
const FOR_ELEVATION = 16;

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
    ...(within(alt, 20_000) && within(sat, 200) && sat >= FOR_ELEVATION && { alt }),
    ...(within(sat, 200) && { sat }),
    ...(within(hdop, 100) && { hdop }),
  };
};

/** How high the device stands. It belongs to the place, so it is gone when somebody moved the device. */
export const ELEVATION = `CASE WHEN jsonb_typeof("d"."meta"->'position'->'alt') = 'number'
    AND "d"."meta"->'position'->'lat' = to_jsonb("d"."lat") AND "d"."meta"->'position'->'lng' = to_jsonb("d"."lng")
  THEN ("d"."meta"->'position'->>'alt')::float8 END`;
export const elevationOf = ({ lat, lng, meta }: Pick<Device, "lat" | "lng" | "meta">): number | null => {
  const place = (meta as { position?: Said } | null)?.position;
  return place && lat != null && place.lat === lat && place.lng === lng ? (place.alt ?? null) : null;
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
