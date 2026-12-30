import { HttpError } from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";
import { soon } from "../redis-outage";
import type { Agent } from "./who";

const LOOKS_A_MINUTE = 60;
const MINUTE = 60_000;

type Counting = {
  multi(): { incr(key: string): any; expire(key: string, seconds: number): any; exec(): Promise<unknown[]> };
};

/** Every copy of this service counts together. An assistant that goes round in circles is stopped here. */
export const countLook = async ({ id }: Agent) => {
  const { client } = RedisCache as unknown as { client: Counting };
  const now = Date.now();
  const key = `agent-looks:${id}:${Math.floor(now / MINUTE)}`;
  const work = client.multi();
  work.incr(key);
  work.expire(key, 2 * 60);
  const [count] = await soon(work.exec());
  if (Number(count) <= LOOKS_A_MINUTE) return;
  const seconds = Math.ceil((MINUTE - (now % MINUTE)) / 1000);
  throw new HttpError(
    429,
    `This connection can do ${LOOKS_A_MINUTE} look-ups a minute. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
  );
};
