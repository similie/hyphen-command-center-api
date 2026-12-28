export const PROBLEM_KINDS = [
  "offline",
  "battery",
  "no_reading",
  "signal",
  "rolled_back",
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

type Switch = { on?: boolean };
/** Where the value is in a message, if it isn't where HyphenOS puts it. */
type Place = { key?: string; unit?: string };

/** What a device profile changes. What isn't here keeps its normal limit. */
export type ProblemLimits = {
  offline?: Switch;
  battery?: Switch & Place & { below?: number; until?: number };
  no_reading?: Switch & { times?: number };
  signal?: Switch & Place & { below?: number; minutes?: number };
  rolled_back?: Switch;
};

export type ProblemDetail = {
  /** What was measured last, and the limit. No unit means the normal scale. */
  value?: number;
  below?: number;
  unit?: string;
  solar?: number;
  /** For a silent device, what it said last. */
  battery?: number;
  batteryUnit?: string;
  /** The sensor, and which of its highlights are empty. */
  name?: string;
  readings?: string[];
  /** The firmware that failed, and the version that runs. */
  build?: string;
  running?: string;
  /** How often it came back within the hour. */
  again?: number;
  /** It went silent with the whole fleet. */
  together?: boolean;
};
