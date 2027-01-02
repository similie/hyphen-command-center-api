import { Device } from "../models";
import { isElevation, isObject } from "./check";

/**
 * Where a device says it is. It only looks when somebody asks it to with `getPosition`,
 * and repeats the answer in every heartbeat until it restarts:
 *
 *   "sys": {"gps": {"at": 1798848212, "lat": 1.234567, "lng": 2.345678, "alt": 149, "sat": 23, "hdop": 0.6}}
 *
 * `alt` is its elevation in metres above the sea.
 */
type Said = { at: number; lat: number; lng: number; alt?: number; rough?: number; sat?: number; hdop?: number };

/**
 * An elevation from fewer satellites than this only becomes the one of the device when somebody
 * accepts it. Until then it waits as `rough`. Indoors, with 5 to 15 of them, one device said 111 and
 * 164 metres at the same spot, and called both good.
 */
const FOR_ELEVATION = 16;
/** With fewer a receiver can't know how high it is. */
const FOR_ROUGH = 4;
/** Metres. Two searches closer than this were at the same place. */
const SAME_PLACE = 50;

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
  const satellites = within(sat, 200) ? sat : 0;
  return {
    at: Number(at),
    lat,
    lng,
    ...(isElevation(alt) && satellites >= FOR_ROUGH && { [satellites >= FOR_ELEVATION ? "alt" : "rough"]: alt }),
    ...(within(sat, 200) && { sat }),
    ...(within(hdop, 100) && { hdop }),
  };
};

const BY_GPS = `to_jsonb("elevation") IN ("meta"->'position'->'alt', "meta"->'position'->'rough')`;
const HERE = `sqrt(power(("lat" - $2) * 111320, 2) + power(("lng" - $3) * 111320 * cos(radians($2)), 2)) < ${SAME_PLACE}`;
/** A new search that heard too few satellites is no reason to forget what is known of this place. */
const STAYS = `coalesce(${BY_GPS} AND $6::float8 IS NULL AND ${HERE}, false)`;

/**
 * After somebody moved devices by hand. An elevation by GPS only counts where it was measured, so
 * it goes, unless they said what it is now.
 */
export const afterMove = async (devices: Device[], changes: Partial<Device>) => {
  if ((changes.lat === undefined && changes.lng === undefined) || changes.elevation !== undefined) return;
  const [gone]: [{ id: string }[]] = await Device.query(
    `UPDATE "device" SET "elevation" = NULL
      WHERE "id" = ANY($1) AND ${BY_GPS}
        AND (to_jsonb("lat"), to_jsonb("lng")) IS DISTINCT FROM ("meta"->'position'->'lat', "meta"->'position'->'lng')
      RETURNING "id"`,
    [devices.map(({ id }) => id)],
  );
  for (const device of devices) if (gone.some(({ id }) => id === device.id)) device.elevation = null;
};

/**
 * Puts the device there on the map, once for each time it looked. So a place that
 * somebody writes down afterwards stays, whatever the next heartbeats say.
 *
 * An elevation that somebody typed in stays even when the device looks again, because
 * satellites are less exact than a measured one. Only what came from GPS gives way to it,
 * also one that somebody accepted.
 */
export const takePosition = async (
  device: Pick<Device, "identity" | "id">,
  sys: Record<string, unknown> | null | undefined,
) => {
  const said = read(sys?.gps);
  if (!said) return;
  const [, moved] = await Device.query(
    `UPDATE "device" SET "lat" = $2, "lng" = $3, "updated_at" = now(),
            "elevation" = CASE WHEN ${STAYS} THEN "elevation" WHEN "elevation" IS NULL OR ${BY_GPS} THEN $6::float8 ELSE "elevation" END,
            "meta" = jsonb_set(CASE jsonb_typeof("meta") WHEN 'object' THEN "meta" ELSE '{}' END, '{position}',
              CASE WHEN ${STAYS} THEN ($4::jsonb - 'rough') || jsonb_build_object('alt', "elevation") ELSE $4::jsonb END)
      WHERE "id" = $1
        AND CASE jsonb_typeof("meta"->'position'->'at') WHEN 'number' THEN ("meta"->'position'->>'at')::numeric ELSE 0 END < $5`,
    [device.id, said.lat, said.lng, JSON.stringify(said), said.at, said.alt ?? null],
  );
  if (moved) await Device.forget([device]);
};
