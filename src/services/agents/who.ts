import { isId } from "../check";

/**
 * An assistant that somebody connected, such as Claude. Command Center checks
 * its key and names it in a session that is only good for one call.
 */
export type Agent = {
  id: string;
  name: string;
  /** Only the devices of these sites. Null is the whole fleet. */
  sites: string[] | null;
  person: { uid: string; name?: string };
};

/** Undefined when the session isn't complete, because then nobody knows what it may see. */
export const agentIn = (session: any): Agent | undefined => {
  const { id, name, sites } = session?.agent ?? {};
  if (!isId(id) || typeof name !== "string") return undefined;
  if (sites !== null && !(Array.isArray(sites) && sites.every(isId))) return undefined;
  const { uid, name: person } = session.user;
  return { id, name, sites, person: { uid, name: person } };
};
