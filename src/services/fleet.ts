import { type DataSource, DataSourceRegistry } from "@similie/ellipsies";
import { SILENT_FOR } from "../models/silent-for";
import { ELEVATION } from "./position";
import { NOT_READINGS } from "./readings";

/** What agents and apps both ask about the fleet. Each only gets the sites of its connection. */

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;
export const query = <T>(sql: string, values: unknown[]): Promise<T[]> => database().query(sql, values);

export const FROM_DEVICES = `FROM "device" "d"
  LEFT JOIN "site" "s" ON "s"."id" = "d"."site"
  LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"`;
/** The sites of the connection are always the first value. */
export const MINE = `($1::uuid[] IS NULL OR "d"."site" = ANY($1))`;
export const ONLINE = `COALESCE("d"."last_touched" > now() - ${SILENT_FOR}, false)`;

export type Found = {
  id: string;
  name: string;
  identity: string;
  notes: string | null;
  lat: number | null;
  lng: number | null;
  /** In metres above the sea, as its GPS measured it. */
  elevation: number | null;
  heard: Date | null;
  online: boolean;
  profile_id: string | null;
  profile: string | null;
  site_id: string | null;
  site: string | null;
  timezone: string | null;
};
export const COLUMNS = `"d"."id", "d"."name", "d"."identity", "d"."notes", "d"."lat", "d"."lng",
  ${ELEVATION} AS "elevation",
  "d"."last_touched" AS "heard", ${ONLINE} AS "online", "d"."profile" AS "profile_id",
  "p"."name" AS "profile", "s"."id" AS "site_id", "s"."name" AS "site", "s"."timezone"`;

export type Message = { id: string; device: string; topic: string; payload: Buffer; created_at: Date };
/** Some devices send every value in a message of its own, so the last one alone can miss most. */
const LAST = 10;
/** The newest first, and nothing from longer than a day before it. */
export const lastMessages = (identities: string[]) =>
  query<Message>(
    `SELECT "last".* FROM unnest($1::varchar[]) AS "asked"("identity"),
       LATERAL (SELECT "created_at" FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                 ORDER BY "created_at" DESC LIMIT 1) AS "newest",
       LATERAL (SELECT "id", "device", "topic", "payload", "created_at" FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                   AND "created_at" <= "newest"."created_at"
                   AND "created_at" > "newest"."created_at" - interval '1 day'
                 ORDER BY "created_at" DESC LIMIT ${LAST}) AS "last"
      ORDER BY "created_at" DESC`,
    [identities, NOT_READINGS],
  );
export const isMaintenance = (topic: string) => topic.includes("/Post/Maintain");
