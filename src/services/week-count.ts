/**
 * How many messages came in on each day of this week and the three before.
 * It goes from device to device in the index on device and time. Looking for
 * the days themselves would read every message there ever was.
 */
export const COUNT_WEEKS = `
  WITH RECURSIVE "names" AS (
    (SELECT "device" FROM "device_streams" ORDER BY "device" LIMIT 1)
    UNION ALL
    SELECT (SELECT "s"."device" FROM "device_streams" "s"
             WHERE "s"."device" > "names"."device" ORDER BY "s"."device" LIMIT 1)
      FROM "names" WHERE "names"."device" IS NOT NULL
  ),
  "first" AS (
    -- A week starts on Sunday.
    SELECT (date_trunc('week', current_date + 1) - interval '22 days')::date AS "day"
  ),
  "counts" AS (
    SELECT "one"."day", SUM("one"."count") AS "count"
      FROM "names" CROSS JOIN LATERAL (
        -- Counting inside keeps it to the last weeks of one device at a time.
        SELECT "created_at"::date AS "day", COUNT(*) AS "count" FROM "device_streams"
         WHERE "device" = "names"."device"
           AND "created_at" >= (SELECT "day" FROM "first")
           AND "created_at" < current_date + 1
         GROUP BY 1
      ) AS "one"
     GROUP BY 1
  )
  SELECT ("first"."day" + "n" / 7 * 7)::timestamp AS "week_start_date",
         to_char("first"."day" + "n" / 7 * 7, 'YYYY-MM-DD') AS "week_label",
         "first"."day" + "n" AS "date",
         to_char("first"."day" + "n", 'FMDay') AS "weekday_name",
         COALESCE("counts"."count", 0)::int AS "stream_count"
    FROM "first" CROSS JOIN generate_series(0, 27) AS "n"
    LEFT JOIN "counts" ON "counts"."day" = "first"."day" + "n"
   ORDER BY "n"
`;
