import { HttpError } from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";
import { conflict } from "../check";
import { soon } from "../redis-outage";
import type { Agent } from "./who";

const MINUTE = 60_000;

type Client = {
  multi(): { incr(key: string): any; expire(key: string, seconds: number): any; exec(): Promise<unknown[]> };
  set(key: string, value: string, options: { NX: true; PX: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
};
const redis = () => (RedisCache as unknown as { client: Client }).client;

export class TooMany extends HttpError {
  /** `before` when it was told so already in this minute. */
  public constructor(message: string, public readonly before: boolean) {
    super(429, message);
    // HttpError makes every kind of it a plain one.
    Object.setPrototypeOf(this, TooMany.prototype);
  }
}

/** Every copy of this service counts together. */
export const tally = async (name: string) => {
  const now = Date.now();
  const key = `${name}:${Math.floor(now / MINUTE)}`;
  const work = redis().multi();
  work.incr(key);
  work.expire(key, 2 * 60);
  const [found] = await soon(work.exec());
  return { times: Number(found), seconds: Math.ceil((MINUTE - (now % MINUTE)) / 1000) };
};
/** An assistant that goes round in circles is stopped here. */
const count = async ({ id }: Agent, what: string, most: number, can: string) => {
  const { times, seconds } = await tally(`agent-${what}:${id}`);
  if (times <= most) return;
  throw new TooMany(
    `This connection can ${can}${most === 1 ? "" : "s"} a minute. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    times > most + 1,
  );
};
export const countLook = (agent: Agent, most: number) => count(agent, "looks", most, `do ${most} look-up`);
export const countOrder = (agent: Agent, most: number) => count(agent, "orders", most, `give ${most} order`);

/** Longer than it takes to give an order. */
const GIVING = 15_000;
/** Two that ask for the same thing in the same moment don't both get it. */
export const oneAtATime = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
  const key = `agent-order:${name}`;
  if (!(await soon(redis().set(key, "1", { NX: true, PX: GIVING })))) {
    return conflict("An order for the same thing is just going to this device. See what came of it with list_orders.");
  }
  try {
    return await work();
  } finally {
    await redis().del(key).catch(() => {});
  }
};
