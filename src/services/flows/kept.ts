import { Device } from "../../models";
import type { StoredMessage } from "../../models/types";
import { soon } from "../redis-outage";
import { queue } from "./line";
import { byId, some } from "./lost";

/**
 * What people can look at for a while. It is only in Redis, the last few of
 * each, and gone after a day. No flow depends on it.
 */
const KEPT_FOR = 24 * 60 * 60;
const redis = () => queue("flow-deliveries").client;

/** The oldest first. Nobody waits for this, and nothing goes wrong without it. */
export const keep = (lists: Map<string, { at: string }[]>, most: number) => {
  redis()
    .then((client) => {
      const work = client.multi();
      for (const [key, lines] of lists) {
        const last = lines.slice(-most).map((line) => JSON.stringify(line));
        work.lpush(key, ...last).ltrim(key, 0, most - 1).expire(key, KEPT_FOR);
      }
      return work.exec();
    })
    .catch((error) => console.error("Could not keep what a flow did:", error.message));
};

/** The newest first. */
export const kept = async <T extends { at: string }>(key: string, most: number): Promise<T[]> => {
  const all: string[] = await soon(redis().then((client) => client.lrange(key, 0, most - 1)));
  const oldest = Date.now() - KEPT_FOR * 1000;
  return all.map((one) => JSON.parse(one) as T).filter(({ at }) => Date.parse(at) >= oldest);
};

/** The devices that these are about, by id. */
export const devicesOf = async (all: { device?: string | null }[]) => {
  const devices = byId(await Device.findBy({ id: some(all.map(({ device }) => device)) }));
  return (id: string | null | undefined): StoredMessage["device"] | null => {
    const found = devices.get(id ?? "");
    return found ? { id: found.id as string, name: found.name ?? null, identity: found.identity } : null;
  };
};
