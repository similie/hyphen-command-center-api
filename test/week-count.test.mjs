import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNT_WEEKS } from "../src/services/week-count.ts";
import { ROLE, call, sql } from "./support/api.mjs";

const plain = `
  select to_char(created_at, 'YYYY-MM-DD') as day, count(*)::int as count
    from device_streams group by 1`;

test("messages are counted per day for four weeks, without reading them all", async () => {
  // Ten devices, every half hour for half a year, and some that are still to come.
  await sql(
    `insert into device_streams (device, topic, payload, created_at, updated_at)
     select 'counted-' || d, 'Hy/Post/Reading', '', now() - (i * 30 || ' minutes')::interval, now()
       from generate_series(1, 10) as d, generate_series(-96, 2 * 24 * 180) as i`,
  );
  await sql(`analyze device_streams`);

  const [{ today }] = await sql(`select to_char(current_date, 'YYYY-MM-DD') as today`);
  const [counted, all] = [await sql(COUNT_WEEKS), await sql(plain)];
  const byDay = new Map(all.map(({ day, count }) => [day, count]));
  const name = (date) => new Date(date).toLocaleDateString("sv-SE");
  assert.equal(counted.length, 28);
  assert.equal(new Set(counted.map(({ week_label }) => week_label)).size, 4);
  for (const [i, { date, week_label, weekday_name, stream_count }] of counted.entries()) {
    const day = name(date);
    assert.equal(stream_count, day > today ? 0 : (byDay.get(day) ?? 0), day);
    if (i % 7 === 0) assert.deepEqual([week_label, weekday_name], [day, "Sunday"]);
  }
  assert.ok(counted.some(({ date }) => name(date) === today));

  const plan = (await sql(`explain ${COUNT_WEEKS}`)).map((row) => row["QUERY PLAN"]).join("\n");
  assert.doesNotMatch(plan, /Seq Scan on device_streams/, plan);
  assert.match(plan, /device_streams_device_time/);
});

test("the statistics hold the count of the weeks", async () => {
  const { status, json } = await call("GET", "devices/statistics", { as: ROLE.VISITOR });
  assert.equal(status, 200);
  assert.equal(json.deviceWeeklyCounts.length, 28);
  assert.deepEqual(Object.keys(json.deviceWeeklyCounts[0]).sort(), [
    "date", "stream_count", "week_label", "week_start_date", "weekday_name",
  ]);
});
