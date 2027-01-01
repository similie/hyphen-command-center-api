import { HttpError, NotFoundError } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import { createHash, randomBytes } from "node:crypto";
import { Device, Site } from "../models";
import type PublicPage from "../models/public-page";
import type { PublicReading } from "../models/public-page";
import { isId, isObject, onlyKnown, optionalText, refuse, text } from "./check";
import { FROM_DEVICES, isMaintenance, lastMessages, ONLINE, query } from "./fleet";
import { meaningOf } from "./flows/meaning";
import { MINUTE, zoneOf } from "./history/clock";
import { momentOf } from "./history/hours";
import { historyOf, knownOf, meaningIn, type History, type Meaning } from "./history/look";
import { parse } from "./readings";

/** What people without an account see of a device. Command Center makes a page of it. */

// ---------- what somebody set up
export type PageSettings = Pick<PublicPage, "open" | "title" | "readings"> & {
  /** Null when there is no link yet. */
  key: string | null;
  about: string | null;
};
const MOST_READINGS = 12;
/** Without the ones that look alike on paper. */
const LETTERS = "23456789abcdefghijkmnpqrstuvwxyz";
/** Nobody guesses 80 bits, and it still fits in a small printed code. */
const newKey = () => Array.from(randomBytes(16), (byte) => LETTERS[byte & 31]).join("");
const KEY = new RegExp(`^[${LETTERS}]{16}$`);

const COLUMNS = `"key", "open", "title", "about", "readings"`;
const deviceBy = async (id: unknown) => {
  const device = isId(id) && (await Device.findOneBy({ id: id as UUID }));
  return device || Promise.reject(new NotFoundError("Device not found"));
};

export const pageSettings = async (id: string): Promise<PageSettings> => {
  const device = await deviceBy(id);
  const [found] = await query<PageSettings>(`SELECT ${COLUMNS} FROM "public_page" WHERE "device" = $1`, [device.id]);
  return found ?? { key: null, open: false, title: device.name ?? "", about: null, readings: [] };
};

const checkReadings = async (device: Device, asked: unknown) => {
  if (!Array.isArray(asked)) return refuse("Say which values it shows");
  if (asked.length > MOST_READINGS) refuse(`A page shows ${MOST_READINGS} values at most`);
  const readings: PublicReading[] = [];
  const known = await knownOf(device);
  for (const one of asked) {
    if (!isObject(one)) return refuse("Say which values it shows");
    onlyKnown(one, ["id", "name"], "A value");
    const name = optionalText(one.name, "The name of a value", 60);
    await meaningIn(device, one.id, known);
    if (readings.some(({ id }) => id === one.id)) refuse("A value is there twice");
    readings.push({ id: one.id as string, ...(name && { name }) });
  }
  return readings;
};

export const keepPage = async (id: string, asked: unknown): Promise<PageSettings> => {
  const device = await deviceBy(id);
  if (!isObject(asked)) return refuse("Say what the page shows");
  onlyKnown(asked, ["open", "title", "about", "readings"], "A public page");
  const title = text(asked.title, "The title", 80);
  const about = optionalText(asked.about, "The text", 1000) ?? null;
  const { open } = asked;
  if (typeof open !== "boolean") return refuse("The page is open or closed");
  const readings = await checkReadings(device, asked.readings);
  if (open && !readings.length) refuse("Choose a value first. The page would be empty");
  const [kept] = await query<PageSettings>(
    `INSERT INTO "public_page" ("device", "key", "open", "title", "about", "readings", "created_at", "updated_at")
     VALUES ($1, $2, $3, $4, $5, $6, now(), now())
     ON CONFLICT ("device") DO UPDATE SET "open" = excluded."open", "title" = excluded."title", "about" = excluded."about",
       "readings" = excluded."readings", "updated_at" = now()
     RETURNING ${COLUMNS}`,
    [device.id, newKey(), open, title, about, JSON.stringify(readings)],
  );
  return kept;
};

/** The one before, and every code that was printed with it, opens nothing any more. */
export const changeLink = async (id: string): Promise<PageSettings> => {
  const device = await deviceBy(id);
  await query(`UPDATE "public_page" SET "key" = $2, "updated_at" = now() WHERE "device" = $1`, [device.id, newKey()]);
  return pageSettings(id);
};

// ---------- who asks
/** Command Center names one page in a session that is only good for one call. There is no person in it. */
export const pageIn = (session: any): string | undefined => {
  if (session?.user !== undefined || session?.agent !== undefined || session?.app !== undefined) return undefined;
  return typeof session?.page === "string" && KEY.test(session.page) ? session.page : undefined;
};

// ---------- what anybody sees
/** Nothing in here says which device it is, or where. */
export type ShownPage = {
  title: string;
  about: string | null;
  zone: string;
  /** When the device was heard last, and whether it should have been heard since. */
  heard: number | null;
  silent: boolean;
  readings: ShownReading[];
};
export type ShownReading = {
  /** Only good on this page. */
  id: string;
  name: string;
  unit: string;
  decimals: number;
  show: "line" | "bar" | "number";
  /** Null when the sensor gave none. */
  value: number | null;
  /** Null when it wasn't in the last messages. */
  at: number | null;
};
export type ShownHistory = Omit<History, "device" | "reading">;

type Page = { page: string; changed: Date; device: string; heard: Date | null; online: boolean; title: string; about: string | null; readings: PublicReading[] };
const closed = () => new NotFoundError("There is no such page");
const openPage = async (key: string): Promise<Page> => {
  const [found] = await query<Page>(
    `SELECT "w"."id" AS "page", "w"."updated_at" AS "changed", "w"."title", "w"."about", "w"."readings",
            "d"."id" AS "device", "d"."last_touched" AS "heard", ${ONLINE} AS "online"
     ${FROM_DEVICES} JOIN "public_page" "w" ON "w"."device" = "d"."id"
      WHERE "w"."key" = $1 AND "w"."open"`,
    [key],
  );
  return found ?? Promise.reject(closed());
};
/** The id of a value has those of a highlight and a sensor in it. */
const markOf = ({ page }: Page, reading: string) => createHash("sha256").update(`${page} ${reading}`).digest("hex").slice(0, 10);

/** Many people can have a page open at once, and they all see the same. */
const kept = new Map<string, { until: number; answer: Promise<unknown> }>();
const MOST_KEPT = 1000;
/** Somebody can ask for every day there ever was. That may not slow down the others. */
const MOST_WORK = 240;
let work = { minute: 0, times: new Map<string, number>() };
const keep = <T>(page: Page, what: string, seconds: number, make: () => Promise<T>): Promise<T> => {
  const now = Date.now();
  const name = `${page.page} ${+page.changed} ${what}`;
  const known = kept.get(name);
  if (known && known.until > now) return known.answer as Promise<T>;
  const minute = Math.floor(now / MINUTE);
  if (work.minute !== minute) work = { minute, times: new Map() };
  const times = (work.times.get(page.page) ?? 0) + 1;
  work.times.set(page.page, times);
  if (times > MOST_WORK) throw new HttpError(429, "Too many ask for this page. Try again in a minute");
  const answer = make();
  kept.delete(name);
  kept.set(name, { until: now + seconds * 1000, answer });
  if (kept.size > MOST_KEPT) kept.delete(kept.keys().next().value!);
  answer.catch(() => kept.delete(name));
  return answer;
};

const shownIn = async (page: Page): Promise<ShownPage> => {
  const device = await deviceBy(page.device);
  const [known, messages, site] = await Promise.all([
    knownOf(device),
    lastMessages([device.identity]),
    device.site ? Site.findOneBy({ id: device.site as UUID }) : null,
  ]);
  const found = messages
    .flatMap(({ topic, payload, created_at }) => {
      const content = isMaintenance(topic) ? null : parse(payload);
      const moment = content && momentOf(content, created_at);
      return moment ? [{ at: moment.at, content }] : [];
    })
    // What a device kept for later can come after what it measured since.
    .sort((a, b) => b.at - a.at);
  const readings: ShownReading[] = [];
  for (const { id, name } of page.readings) {
    // A highlight can be deleted and a sensor taken off. Then the rest is still there.
    const meaning: Meaning | null = await meaningIn(device, id, known).catch(() => null);
    if (!meaning) continue;
    const { highlight, from } = meaning;
    let last: { value: number | null; at: number } | undefined;
    for (const { at, content } of found) {
      const one = meaningOf(highlight, known, content).find((each) => each.from === from);
      if (one) last = { value: one.value, at };
      if (last) break;
    }
    readings.push({
      id: markOf(page, id),
      name: name ?? meaning.name,
      unit: highlight.unit,
      decimals: highlight.decimals,
      show: meaning.show,
      value: last?.value ?? null,
      at: last?.at ?? null,
    });
  }
  return {
    title: page.title,
    about: page.about,
    zone: zoneOf(site ? site.timezone : undefined, device.tzOffsetHours),
    heard: page.heard && +page.heard,
    silent: !page.online,
    readings,
  };
};

export const shownPage = async (key: string) => {
  const page = await openPage(key);
  return keep(page, "now", 15, () => shownIn(page));
};

export const shownHistory = async (key: string, asked: Record<string, unknown>): Promise<ShownHistory> => {
  const page = await openPage(key);
  const { reading, range, on } = asked;
  const chosen = page.readings.find(({ id }) => markOf(page, id) === reading);
  if (!chosen) throw new NotFoundError("This page has no such value");
  // Only what makes a difference, so nobody gets past the answers that are kept.
  for (const one of [range, on ?? ""]) if (typeof one !== "string" || one.length > 10) refuse("That isn't a time");
  return keep(page, `${chosen.id} ${range} ${on ?? ""}`, 60, async () => {
    const { device: _device, reading: _reading, ...history } = await historyOf({ device: page.device, reading: chosen.id, range, on });
    return history;
  });
};
