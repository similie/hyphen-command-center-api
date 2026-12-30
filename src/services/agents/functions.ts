import type { CommandDescription } from "../../models";
import type { ForAgents } from "../../models/types";

/**
 * Whether agents may use a function. What people don't get under Controls, or
 * what has a password in it, isn't for agents either, whatever somebody chose.
 */
export const forAgents = (about?: CommandDescription): ForAgents => {
  if (!about) return "ask";
  if (about.listed === false || about.input.secret) return "never";
  return about.agents;
};
/** The same words as on the page where people choose it. */
export const IN_WORDS: Record<ForAgents, string> = {
  safe: "safe",
  ask: "needs approval",
  never: "not for agents",
};
