/** Days and hours in the time zone of a place. */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const clocks = new Map<string, Intl.DateTimeFormat>();
const clockOf = (zone: string) => {
  let clock = clocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      ...{ year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" },
    });
    clocks.set(zone, clock);
  }
  return clock;
};

/** No clock changes in between, and asking is slow. */
const STEP = 15 * MINUTE;
const known = new Map<string, number>();
/** How far the clock there is ahead of UTC. */
export const offsetAt = (zone: string, at: number): number => {
  const start = Math.floor(at / STEP) * STEP;
  const key = `${zone} ${start}`;
  const before = known.get(key);
  if (before !== undefined) return before;
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    clockOf(zone).formatToParts(start).map(({ type, value }) => [type, Number(value)]),
  );
  const offset = Date.UTC(year, month - 1, day, hour, minute, second) - start;
  if (known.size > 50_000) known.clear();
  known.set(key, offset);
  return offset;
};

const after = (value: number, size: number) => ((value % size) + size) % size;
/** When the hour started on the clock there, which isn't a full hour of UTC everywhere. */
export const hourStart = (zone: string, at: number) => at - after(at + offsetAt(zone, at), HOUR);
/** Two zones with the same one have their hours at the same moments. */
export const gridOf = (zone: string) =>
  [Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 1)].map((at) => after(offsetAt(zone, at), HOUR) / MINUTE).join();

/** A date is kept as its midnight in UTC, so that counting with it is simple. */
export const dateAt = (zone: string, at: number) => Math.floor((at + offsetAt(zone, at)) / DAY) * DAY;
/** When a date starts there. Where clocks change at midnight, that isn't at 0:00, or there are two of them. */
export const startOfDate = (zone: string, date: number) => {
  const starts = [date - DAY, date + DAY].map((near) => date - offsetAt(zone, near)).sort((a, b) => a - b);
  return starts.find((at) => at + offsetAt(zone, at) >= date) ?? starts[1];
};

/** Where a device is: the zone of its site, or else its own clock. */
export const zoneOf = (site?: string | null, hours?: number | null) => {
  if (site) return site;
  if (!hours || hours < -12 || hours > 14) return "UTC";
  const minutes = Math.round(Math.abs(hours) * 60);
  // These names count the other way round, and only know whole hours.
  if (minutes % 60 === 0) return `Etc/GMT${hours > 0 ? "-" : "+"}${minutes / 60}`;
  const two = (part: number) => String(Math.trunc(part)).padStart(2, "0");
  return `${hours > 0 ? "+" : "-"}${two(minutes / 60)}:${two(minutes % 60)}`;
};
