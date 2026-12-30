import { isId } from "../check";

/** What a connection may do. Each one also has what is before it. */
export const RIGHTS = ["look", "safe", "all"] as const;
export type Right = (typeof RIGHTS)[number];

/**
 * An assistant that somebody connected, such as Claude. Command Center checks
 * its key and names it in a session that is only good for one call.
 */
export type Agent = {
  id: string;
  name: string;
  /** Only the devices of these sites. Null is the whole fleet. */
  sites: string[] | null;
  /** Only look, also run what people marked as safe, or run any function that is for agents. */
  may: Right;
  person: { uid: string; name?: string };
};

/** Undefined when the session isn't complete, because then nobody knows what it may see. */
export const agentIn = (session: any): Agent | undefined => {
  const { id, name, sites, may } = session?.agent ?? {};
  if (!isId(id) || typeof name !== "string") return undefined;
  if (sites !== null && !(Array.isArray(sites) && sites.every(isId))) return undefined;
  if (!RIGHTS.includes(may)) return undefined;
  const { uid, name: person } = session.user;
  return { id, name, sites, may, person: { uid, name: person } };
};
