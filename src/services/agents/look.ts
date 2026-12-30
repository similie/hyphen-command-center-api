import { type DataSource, DataSourceRegistry, In, IsNull } from "@similie/ellipsies";
import {
  CommandDescription,
  DeviceConfig,
  DeviceProblem,
  DeviceRegistration,
  DeviceSensor,
  DeviceSensorSetting,
  Highlight,
  Sensor,
} from "../../models";
import { SILENT_FOR } from "../../models/silent-for";
import { DeviceConfigEnum, type CommandInput, type CommandMeta } from "../../models/types";
import { refuse } from "../check";
import { closest } from "../commands";
import { withoutFirmwareKey } from "../firmware-key";
import { meaningOf } from "../flows/meaning";
import { NOT_READINGS, parse } from "../readings";
import { forAgents, IN_WORDS } from "./functions";
import { cutToFit, inParts, sizeOf, thoseThatFit } from "./parts";
import type { Agent } from "./who";

/** What an assistant can look at. Every question is only about the sites of its connection. */

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;
const query = <T>(sql: string, values: unknown[]): Promise<T[]> => database().query(sql, values);

const FROM_DEVICES = `FROM "device" "d"
  LEFT JOIN "site" "s" ON "s"."id" = "d"."site"
  LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"`;
/** The sites of the connection are always the first value. */
const MINE = `($1::uuid[] IS NULL OR "d"."site" = ANY($1))`;
const ONLINE = `COALESCE("d"."last_touched" > now() - ${SILENT_FOR}, false)`;
const IN_ORDER = `ORDER BY lower("d"."name"), "d"."identity"`;
/** More than fits in one answer. */
const MOST = 50;

const MINUTE = 60_000;
const minutesAgo = (at: Date) => Math.max(0, Math.round((Date.now() - at.getTime()) / MINUTE));
/** Without the noise that a computer adds to a sum. */
const tidy = (value: number, digits = 10) => Number(value.toPrecision(digits));
/** About a metre. */
const place = (degrees: number | null) => degrees && Number(degrees.toFixed(5));
/** What isn't there takes no room. */
const known = <T extends object>(values: T) =>
  Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null && value !== ""),
  ) as Partial<T>;

// ---------- finding
const named = async (
  agent: Agent,
  { table, what, where }: { table: string; what: string; where?: string },
  text: string,
) => {
  const found = await query<{ id: string }>(
    `SELECT "id" FROM "${table}" WHERE ($1::uuid[] IS NULL OR ${where ?? "true"})
        AND (lower("name") = lower($2) OR "id"::text = lower($2))`,
    [agent.sites, text.trim()],
  );
  return found.length ? found.map(({ id }) => id) : refuse(`There is no ${what} "${text}". fleet_overview lists them.`);
};
const SITE = { table: "site", what: "site", where: `"id" = ANY($1)` };
const PROFILE = { table: "device_profile", what: "profile" };

type Found = {
  id: string;
  name: string;
  identity: string;
  notes: string | null;
  lat: number | null;
  lng: number | null;
  heard: Date | null;
  online: boolean;
  profile_id: string | null;
  profile: string | null;
  site: string | null;
  timezone: string | null;
};
const COLUMNS = `"d"."id", "d"."name", "d"."identity", "d"."notes", "d"."lat", "d"."lng",
  "d"."last_touched" AS "heard", ${ONLINE} AS "online", "d"."profile" AS "profile_id",
  "p"."name" AS "profile", "s"."name" AS "site", "s"."timezone"`;

export const byNameOrIdentity = async (agent: Agent, text: string): Promise<Found> => {
  const found = await query<Found>(
    `SELECT ${COLUMNS} ${FROM_DEVICES} WHERE ${MINE}
        AND ("d"."identity" = $2 OR "d"."id"::text = lower($2) OR lower("d"."name") = lower($2)) ${IN_ORDER}`,
    [agent.sites, text.trim()],
  );
  const exact = found.find(({ identity }) => identity === text.trim());
  if (exact) return exact;
  if (!found.length) return refuse(`There is no device "${text}". find_devices looks for a part of a name.`);
  if (found.length === 1) return found[0];
  const all = found.slice(0, 10).map(({ identity }) => identity).join(", ");
  return refuse(`${found.length} devices are called "${text}". Use the identity of one: ${all}`);
};

export type Filter = { text?: string; site?: string; profile?: string; online?: boolean; device?: string };
/** The devices that somebody asks about, as a condition and its values. */
const filtered = async (agent: Agent, { text, site, profile, online, device }: Filter) => {
  const values: unknown[] = [agent.sites];
  const where = [MINE];
  const add = (condition: (place: string) => string, value: unknown) => {
    where.push(condition(`$${values.push(value)}`));
  };
  if (device) add((id) => `"d"."id" = ${id}`, (await byNameOrIdentity(agent, device)).id);
  if (site) add((ids) => `"d"."site" = ANY(${ids}::uuid[])`, await named(agent, SITE, site));
  if (profile) add((ids) => `"d"."profile" = ANY(${ids}::uuid[])`, await named(agent, PROFILE, profile));
  if (online !== undefined) add((is) => `${ONLINE} = ${is}`, online);
  if (text?.trim()) {
    const like = `%${text.trim().replace(/[\\%_]/g, "\\$&")}%`;
    add((part) => `("d"."name" ILIKE ${part} OR "d"."identity" ILIKE ${part})`, like);
  }
  return { where, values, add };
};
type Filtered = Awaited<ReturnType<typeof filtered>>;

const pageOf = async ({ where, values }: Filtered, start: number, most = MOST) => {
  const condition = `${FROM_DEVICES} WHERE ${where.join(" AND ")}`;
  const [devices, [{ total }]] = await Promise.all([
    query<Found>(`SELECT ${COLUMNS} ${condition} ${IN_ORDER} OFFSET ${start} LIMIT ${most}`, values),
    query<{ total: number }>(`SELECT count(*)::int AS "total" ${condition}`, values),
  ]);
  return { devices, total };
};

const inShort = ({ name, identity, site, profile, online, heard, lat, lng }: Found) => ({
  name,
  identity,
  ...known({ site, profile }),
  online,
  ...known({ last_heard: heard?.toISOString(), lat: place(lat), lng: place(lng) }),
});

export const findDevices = async (agent: Agent, { start = 0, ...filter }: Filter & { start?: number }) => {
  const { devices, total } = await pageOf(await filtered(agent, filter), start);
  return inParts("devices", devices.map(inShort), { start, total });
};

// ---------- problems
const openProblems = async (devices: Pick<Found, "id" | "name" | "identity">[] | null, agent: Agent, most: number) => {
  const rows = await query<{ name: string; identity: string; kind: string; detail: any; started_at: Date; all: number }>(
    `SELECT "d"."name", "d"."identity", "o"."kind", "o"."detail", "o"."started_at", count(*) OVER ()::int AS "all"
       FROM "device_problem" "o" JOIN "device" "d" ON "d"."id" = "o"."device"
      WHERE ${MINE} AND "o"."ended_at" IS NULL AND ($2::uuid[] IS NULL OR "d"."id" = ANY($2))
      ORDER BY "o"."started_at" DESC LIMIT ${most}`,
    [agent.sites, devices && devices.map(({ id }) => id)],
  );
  const list = rows.map(({ name, identity, kind, detail, started_at }) => ({
    device: name,
    identity,
    problem: kind,
    since: started_at.toISOString(),
    ...known({
      value: detail.value,
      below: detail.below,
      unit: detail.unit,
      sensor: detail.name,
      readings: detail.readings?.join(", "),
      build: detail.build,
      running: detail.running,
    }),
  }));
  return { list, all: rows[0]?.all ?? 0 };
};

export const fleetOverview = async (agent: Agent) => {
  const [[devices], sites, [alone], profiles, highlights, problems] = await Promise.all([
    query<{ total: number; online: number }>(
      `SELECT count(*)::int AS "total", (count(*) FILTER (WHERE ${ONLINE}))::int AS "online" ${FROM_DEVICES} WHERE ${MINE}`,
      [agent.sites],
    ),
    query<{ name: string; timezone: string; devices: number; online: number }>(
      `SELECT "s"."name", "s"."timezone", count("d"."id")::int AS "devices", (count(*) FILTER (WHERE ${ONLINE}))::int AS "online"
         FROM "site" "s" LEFT JOIN "device" "d" ON "d"."site" = "s"."id" LEFT JOIN "device_profile" "p" ON "p"."id" = "d"."profile"
        WHERE $1::uuid[] IS NULL OR "s"."id" = ANY($1)
        GROUP BY "s"."id" ORDER BY lower("s"."name")`,
      [agent.sites],
    ),
    query<{ devices: number; online: number }>(
      `SELECT count(*)::int AS "devices", (count(*) FILTER (WHERE ${ONLINE}))::int AS "online" ${FROM_DEVICES} WHERE ${MINE} AND "d"."site" IS NULL`,
      [agent.sites],
    ),
    query<{ name: string; devices: number }>(
      `SELECT "p"."name", count(*)::int AS "devices" ${FROM_DEVICES} WHERE ${MINE} AND "p"."id" IS NOT NULL GROUP BY "p"."id" ORDER BY 2 DESC, 1`,
      [agent.sites],
    ),
    Highlight.find({ order: { position: "ASC" } }),
    openProblems(null, agent, 15),
  ]);
  // A large fleet has more of them than an answer can hold.
  const shownSites = sites.slice(0, 35);
  const measured = highlights.map(({ name, unit }) => ({ name, unit })).slice(0, 40);
  return {
    now: new Date().toISOString(),
    devices: { ...devices, offline: devices.total - devices.online },
    sites: shownSites,
    ...(sites.length > shownSites.length && { more_sites: sites.length - shownSites.length }),
    ...(alone.devices && { without_site: alone }),
    profiles: profiles.slice(0, 15),
    highlights: measured,
    open_problems: problems.list,
    ...(problems.all > problems.list.length && { more_problems: problems.all - problems.list.length }),
  };
};

// ---------- one device
/** What a function takes, for as far as somebody described it. */
const inputOf = ({ kind, min, max, whole, unit, choices, hint, secret }: Partial<CommandInput>) =>
  kind && kind !== "none" ? known({ kind, min, max, whole, unit, choices, hint, secret }) : undefined;

/** What the device said it has, when it last started. */
export const namesOn = async (identity: string) => {
  const [last] = await DeviceRegistration.find({ where: { identity }, order: { createdAt: "DESC" }, take: 1 });
  // The name becomes a part of the topic of an order.
  const names = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter(
      (name): name is string => typeof name === "string" && /^[^/+#$\0]+$/.test(name),
    );
  return last && { functions: names(last.functions), variables: names(last.variables) };
};

export const getDevice = async (agent: Agent, { device: asked }: { device: string }) => {
  const device = await byNameOrIdentity(agent, asked);
  const mine = { device: device.id };
  const [sensors, settings, has, descriptions, problems] = await Promise.all([
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
    namesOn(device.identity),
    CommandDescription.find(),
    openProblems([device], agent, 10),
  ]);
  const kinds = await Sensor.findBy({ id: In(sensors.map(({ sensor }) => sensor)) as any });
  const describe = (type: string, names: string[] = []) =>
    names.flatMap((name) => {
      const about = closest(descriptions, type, name, device.profile_id);
      // Another page of Hyphen takes care of it, such as a firmware update.
      if (about?.listed === false) return [];
      const agents = forAgents(about);
      return [
        {
          name,
          ...known({ description: about?.description, input: about && inputOf(about.input), warning: about?.confirm }),
          ...((type === "Function" || agents === "never") && { agents: IN_WORDS[agents] }),
        },
      ];
    });
  return {
    ...inShort(device),
    ...known({ timezone: device.timezone, notes: device.notes?.slice(0, 1000) }),
    sensors: sensors.map(({ key, sensor }) => ({
      key,
      ...known({
        name: kinds.find(({ id }) => id === sensor)?.name,
        called: settings.find((setting) => setting.key === key)?.nickname,
      }),
    })),
    functions: describe("Function", has?.functions),
    variables: describe("Variable", has?.variables),
    open_problems: problems.list.map(({ device: _device, identity: _identity, ...problem }) => problem),
  };
};

// ---------- values
type Message = { device: string; topic: string; payload: Buffer; created_at: Date };
/** Some devices send every value in a message of its own, so the last one alone can miss most. */
const LAST = 10;
/** The newest first, and nothing from longer than a day before it. */
const lastMessages = (identities: string[]) =>
  query<Message>(
    `SELECT "last".* FROM unnest($1::varchar[]) AS "asked"("identity"),
       LATERAL (SELECT "created_at" FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                 ORDER BY "created_at" DESC LIMIT 1) AS "newest",
       LATERAL (SELECT "device", "topic", "payload", "created_at" FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                   AND "created_at" <= "newest"."created_at"
                   AND "created_at" > "newest"."created_at" - interval '1 day'
                 ORDER BY "created_at" DESC LIMIT ${LAST}) AS "last"
      ORDER BY "created_at" DESC`,
    [identities, NOT_READINGS],
  );
/** A minute of data is one message at the most for nearly every device. */
const messagesSince = (identities: string[], minutes: number) =>
  query<Message>(
    `SELECT "last".* FROM unnest($1::varchar[]) AS "asked"("identity"),
       LATERAL (SELECT "device", "topic", "payload", "created_at" FROM "device_streams"
                 WHERE "device" = "asked"."identity" AND "topic" NOT LIKE ALL($2)
                   AND "created_at" > now() - make_interval(mins => $3)
                 ORDER BY "created_at" DESC LIMIT 1500) AS "last"`,
    [identities, NOT_READINGS, minutes],
  );
const isMaintenance = (topic: string) => topic.includes("/Post/Maintain");

type Asked = Filter & { highlight?: string; over_minutes?: number; start?: number };
export const latestValues = async (agent: Agent, { highlight, over_minutes: over, start = 0, ...filter }: Asked) => {
  const all = await Highlight.find({ order: { position: "ASC" } });
  const text = highlight?.trim().toLowerCase();
  const highlights = text ? all.filter(({ id, name }) => id === text || name.toLowerCase() === text) : all;
  if (!highlights.length) {
    refuse(text ? `There is no highlight "${highlight}". fleet_overview lists them.` : "Nobody has set up a highlight yet, so no value has a meaning. get_payloads shows what a device sends.");
  }
  const sources = highlights.flatMap((one) => one.sources);
  const asked = await filtered(agent, filter);
  asked.values.push(sources.flatMap(({ profile }) => profile ?? []), sources.flatMap(({ sensor }) => sensor ?? []));
  const [profiles, sensorsOf] = [asked.values.length - 1, asked.values.length];
  asked.where.push(
    `("d"."profile" = ANY($${profiles}::uuid[]) OR EXISTS (SELECT 1 FROM "device_sensor" "h" WHERE "h"."device" = "d"."id" AND "h"."sensor" = ANY($${sensorsOf}::uuid[])))`,
  );
  // The history of a day is a lot to read, so fewer devices at a time.
  const { devices, total } = await pageOf(asked, start, over ? 20 : MOST);
  if (!devices.length) return inParts("devices", [], { start, total });

  const mine = { device: In(devices.map(({ id }) => id)) };
  const identities = devices.map(({ identity }) => identity);
  const [sensors, settings, last, before] = await Promise.all([
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
    lastMessages(identities),
    over ? messagesSince(identities, over) : [],
  ]);
  const rows = devices.map((device) => {
    const own = {
      profile: device.profile_id,
      sensors: sensors.filter((one) => one.device === device.id),
      settings: settings.filter((one) => one.device === device.id),
    };
    const messages = last.filter((message) => message.device === device.identity);
    const about = { device: device.name, identity: device.identity, online: device.online };
    if (!messages.length) return { ...about, note: "no readings yet", values: [] };

    const contents = messages.map(({ payload }) => parse(payload));
    const newest = minutesAgo(messages[0].created_at);
    const history = before
      .filter((message) => message.device === device.identity && !isMaintenance(message.topic))
      .map(({ payload }) => parse(payload) as Record<string, unknown> | null)
      .filter((content) => content && content.stale !== true);
    const values = highlights.flatMap((one) => {
      const found = new Map<string, { name: string; value: number | null; age: number }>();
      messages.forEach(({ created_at }, i) => {
        for (const { from, name, value } of meaningOf(one, own, contents[i])) {
          if (!found.has(from)) found.set(from, { name, value, age: minutesAgo(created_at) });
        }
      });
      const numbers = new Map<string, number[]>();
      for (const content of history) {
        for (const { from, value } of meaningOf(one, own, content)) {
          if (value !== null) numbers.set(from, [...(numbers.get(from) ?? []), value]);
        }
      }
      return [...found].map(([from, { name, value, age }]) => ({
        name,
        value: value === null ? null : tidy(value),
        ...known({ unit: one.unit }),
        ...(value === null && { note: "the sensor gave no reading" }),
        ...(age !== newest && { minutes_ago: age }),
        ...(over && { over: summary(numbers.get(from) ?? []) }),
      }));
    });
    const note = isMaintenance(messages[0].topic)
      ? "sent during maintenance, so nobody should act on it"
      : (contents[0] as Record<string, unknown> | null)?.stale === true
        ? "it came in late, so the values are from an earlier moment"
        : undefined;
    return { ...about, at: messages[0].created_at.toISOString(), minutes_ago: newest, ...known({ note }), values };
  });
  return inParts("devices", rows, { start, total });
};

const summary = (values: number[]) => {
  if (!values.length) return { readings: 0 };
  const sum = values.reduce((all, value) => all + value, 0);
  return {
    readings: values.length,
    lowest: tidy(values.reduce((a, b) => Math.min(a, b))),
    highest: tidy(values.reduce((a, b) => Math.max(a, b))),
    average: tidy(sum / values.length, 6),
    sum: tidy(sum),
  };
};

// ---------- payloads
const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]\d\d:\d\d)$/;

export const getPayloads = async (
  agent: Agent,
  { device: asked, kind = "readings", before, limit = 5 }: { device: string; kind?: string; before?: string; limit?: number },
) => {
  const device = await byNameOrIdentity(agent, asked);
  if (before !== undefined && (!MOMENT.test(before) || Number.isNaN(Date.parse(before)))) {
    refuse('"before" is a moment such as 2026-01-31T12:00:00Z, or next_before from the previous answer');
  }
  const rows = await query<Message & { moment: string }>(
    `SELECT "topic", "payload", "created_at",
            to_char("created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "moment"
       FROM "device_streams"
      WHERE "device" = $1 AND ($2::timestamptz IS NULL OR "created_at" < $2)
        AND ${kind === "heartbeats" ? `"topic" LIKE ALL($3)` : `"topic" NOT LIKE ALL($3)`}
      ORDER BY "created_at" DESC LIMIT ${limit + 1}`,
    [device.identity, before ?? null, kind === "heartbeats" ? ["%/Post/Heartbeat%"] : NOT_READINGS],
  );
  const payloads = rows.slice(0, limit).map(({ topic, payload, created_at }) => {
    const content = parse(payload) ?? payload.toString();
    const about = { at: created_at.toISOString(), topic, ...(isMaintenance(topic) && { maintenance: true }) };
    return sizeOf(content) > 7_000
      ? { ...about, cut: true, content: cutToFit(payload.toString()) }
      : { ...about, content };
  });
  const about = { device: device.name, identity: device.identity };
  const fit = thoseThatFit(payloads, about);
  return {
    ...about,
    payloads: fit,
    ...(fit.length && rows.length > fit.length && { next_before: rows[fit.length - 1].moment }),
  };
};

// ---------- orders
const { WAITING, RESOLVED, ERROR, CANCELED, EXPIRED } = DeviceConfigEnum;
export const passed = (moment?: string) => !!moment && Date.parse(moment) <= Date.now();
/** The same stages as on the pages of Command Center, in `src/lib/commands.ts`. */
const stageOf = ({ state, sentCount, meta }: { state: number; sentCount: number; meta: CommandMeta }) => {
  if (state === RESOLVED) return meta.described ? "done" : "answered";
  if (state === ERROR) return "refused by the device";
  if (state === CANCELED) return sentCount ? "canceled after it was sent" : "canceled before it was sent";
  const over = state === EXPIRED || passed(meta.until);
  if (!sentCount) return over ? "never sent" : "waiting for the device";
  if (state === WAITING && !passed(meta.answerBy)) return "sent, no answer yet";
  return !over && meta.repeat ? "no answer yet, and it goes out again" : "sent, and nobody knows whether it worked";
};

/** One order, what came of it and who gave it. */
export const orderInWords = (order: DeviceConfig, device: string, about: CommandDescription | undefined, agent: Agent) => {
  const { identity, actionName, actionType, data, value, user, sentAt } = order;
  const meta = (order.meta ?? {}) as CommandMeta;
  const secret = meta.secret || about?.input.secret;
  const hide = (text?: string | null) => (text && secret ? "[hidden]" : text && withoutFirmwareKey(text).slice(0, 500));
  const state = stageOf({ ...order, meta });
  const by = meta.agent
    ? meta.agent.id === agent.id
      ? "you"
      : `the agent "${meta.agent.name}"`
    : user && (user === agent.person.uid ? (agent.person.name ?? "the person of this connection") : "someone else");
  return {
    device,
    identity,
    at: (order as { createdAt?: Date }).createdAt?.toISOString(),
    kind: (actionType ?? "Function").toLowerCase(),
    name: actionName,
    state,
    ...known({
      sent: meta.secret ? "[hidden]" : hide(data),
      sent_at: sentAt?.toISOString(),
      waits_until: state === "waiting for the device" ? meta.until : undefined,
      answer: hide(value),
      unit: value && !secret ? about?.input.unit : undefined,
      means: secret ? undefined : about?.input.choices?.find((one) => one.value === value)?.label,
      reason: meta.reason,
      by,
    }),
  };
};

export const listOrders = async (agent: Agent, { device, start = 0 }: { device?: string; start?: number }) => {
  const asked = await filtered(agent, { device });
  const condition = `FROM "device_config" "c" JOIN "device" "d" ON "d"."identity" = "c"."identity" WHERE ${asked.where.join(" AND ")}`;
  const [found, [{ total }], descriptions] = await Promise.all([
    query<{ id: string; device: string; profile: string | null }>(
      `SELECT "c"."id", "d"."name" AS "device", "d"."profile" ${condition} ORDER BY "c"."created_at" DESC, "c"."id" OFFSET ${start} LIMIT ${MOST}`,
      asked.values,
    ),
    query<{ total: number }>(`SELECT count(*)::int AS "total" ${condition}`, asked.values),
    CommandDescription.find(),
  ]);
  const orders = await DeviceConfig.findBy({ id: In(found.map(({ id }) => id)) as any });
  const rows = found.flatMap(({ id, device: name, profile }) => {
    const order = orders.find((one) => one.id === id);
    if (!order) return [];
    return [orderInWords(order, name, closest(descriptions, order.actionType, order.actionName, profile), agent)];
  });
  return inParts("orders", rows, { start, total });
};
