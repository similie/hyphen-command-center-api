import type { ExpressResponse } from "@similie/ellipsies";
import { HttpError } from "@similie/ellipsies";
import { tally } from "../agents/limit";
import { isId } from "../check";

/** What an app may do. The second one also has the first. */
export const APP_RIGHTS = ["read", "run"] as const;
export type AppRight = (typeof APP_RIGHTS)[number];

/**
 * A program that somebody gave a key, such as one that keeps its own database.
 * Command Center checks the key and names the app in a session that is only
 * good for one call. It doesn't act for a person.
 */
export type App = {
  id: string;
  name: string;
  may: AppRight;
  /** Only the devices of these sites. Null is the whole fleet. */
  sites: string[] | null;
};

/** Undefined when the session isn't complete, because then nobody knows what it may see. */
export const appIn = (session: any): App | undefined => {
  if (session?.user !== undefined || session?.agent !== undefined) return undefined;
  const { id, name, may, sites } = session?.app ?? {};
  if (!isId(id) || typeof name !== "string" || !APP_RIGHTS.includes(may)) return undefined;
  if (sites !== null && !(Array.isArray(sites) && sites.every(isId))) return undefined;
  return { id, name, may, sites };
};

/** For each app in a minute. A program that goes round in circles is stopped here. */
const MOST = { calls: 600, listens: 600, orders: 60 };
export type Counted = keyof typeof MOST;

/** Counts a call, and says when to come back if there were too many. Listening and orders have counts of their own. */
export const countCall = async ({ id }: App, res: ExpressResponse, what: Counted = "calls") => {
  const { times, seconds } = await tally(`app-${what}:${id}`);
  const most = MOST[what];
  if (times <= most) return;
  res.setHeader("retry-after", String(seconds));
  const can = what === "orders" ? `give ${most} orders` : `ask ${most} times`;
  throw new HttpError(429, `An app can ${can} a minute. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`);
};
