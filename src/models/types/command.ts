export const INPUT_KINDS = ["none", "number", "choice", "text"] as const;

/** What to type for a function, or how to read a variable. */
export type CommandInput = {
  kind: (typeof INPUT_KINDS)[number];
  min?: number;
  max?: number;
  /** Whole numbers only. */
  whole?: boolean;
  unit?: string;
  choices?: { value: string; label: string }[];
  /** An example or a format, such as "name|password". */
  hint?: string;
  /** Such as a password. It isn't shown or kept after it is sent. */
  secret?: boolean;
};

/** What agents may do with it: use it, use it once a person approved, or nothing. */
export const FOR_AGENTS = ["safe", "ask", "never"] as const;
export type ForAgents = (typeof FOR_AGENTS)[number];

/** An answer that means the device didn't do it. */
export type CommandRefusal = { answer: string; reason?: string };

/** What we know about one command. Kept in the `meta` of a DeviceConfig. */
export type CommandMeta = {
  /** Sent again after the next message, until it is answered. */
  repeat?: boolean;
  secret?: boolean;
  /** Not sent after this moment. */
  until?: string;
  /** Without an answer by then, nobody knows whether it worked. */
  answerBy?: string;
  /** Somebody described what its answers mean. */
  described?: boolean;
  /** Why the device refused it, from the description. */
  reason?: string;
  /** The agent that gave it, for the person in `user`. */
  agent?: { id: string; name: string };
  /** The app that gave it. Then there is no person. */
  app?: { id: string; name: string };
};
