/**
 * A flow is a drawing: a message from a device comes in at the start, passes
 * through steps along wires, and leaves through connections. This is exactly
 * what is saved, exported and run. It never holds a secret.
 */
export type FlowDocument = {
  format: 1;
  start: FlowStart;
  steps: FlowStep[];
  wires: FlowWire[];
  /** Where the steps are drawn. It says nothing about what happens. */
  layout?: Record<string, { x: number; y: number }>;
};

/**
 * A drawing to start from, as a JSON file in `src/templates` or in the folder
 * of `HYPHEN_TEMPLATES`. A `connection` in it is the name of a service.
 */
export type FlowTemplate = {
  format: 1;
  name: string;
  title: string;
  about?: string;
  /** For the notes of the flow. */
  notes?: string;
  document: FlowDocument;
};

/** Devices, or what the system behind a connection answers when a flow sends something there. */
export const FLOW_SOURCES = ["everything", "site", "profile", "device", "sensor", "connection"] as const;
export type FlowStart = {
  from: { kind: (typeof FLOW_SOURCES)[number]; id?: string };
  /** With + and #, as MQTT has them. Empty for every reading. */
  topics: string[];
};

export const FLOW_STEPS = [
  "fields",
  "set",
  "decode",
  "code",
  "condition",
  "paths",
  "each",
  "changed",
  "wait",
  "pace",
  "collect",
  "ask",
  "remember",
  "log",
  "send",
] as const;
export type FlowStepKind = (typeof FLOW_STEPS)[number];
export type FlowStep = {
  /** The same as long as the step is there, so its counts and memory stay with it. */
  id: string;
  kind: FlowStepKind;
  title?: string;
  settings: Record<string, unknown>;
};
/** `out` says which way out of a step that has several. */
export type FlowWire = { from: string; out?: string; to: string };

/** `code` and `values` are for a page in another language, `text` for the rest. */
export type FlowProblem = {
  step?: string;
  code: string;
  values: Record<string, string | number>;
  text: string;
};
export type FlowCheck = { problems: FlowProblem[]; warnings: FlowProblem[] };

/** Failed ones are on a list, until somebody sends them again or takes them off: dropped. */
export type FlowRunState = "waiting" | "working" | "done" | "failed" | "dropped";
export type FlowDeliveryState = "waiting" | "working" | "delivered" | "failed" | "dropped";

// ---------- trying a drawing, and watching what runs

/** A message as a device sent it, from the ones that Hyphen keeps. */
export type StoredMessage = {
  id: string;
  device: { id: string; name: string | null; identity: string };
  topic: string;
  receivedAt: Date;
  content: unknown;
};

type FlowItem = { message: unknown; found: Record<string, unknown> };
/** What a step would send. What signs in is hidden. */
export type FlowRequest =
  | { kind: "request"; method: string; url: string; headers: Record<string, string>; body?: string }
  | { kind: "publish"; topic: string; message: string }
  | { kind: "package"; values: Record<string, unknown> };
/** One message at one step. Without `came`, it was too much to show. */
export type FlowVisit = {
  came?: FlowItem;
  went?: (FlowItem & { out?: string })[];
  sends?: FlowRequest;
  /** It would wait here, and the trial goes on at once. */
  waits?: { kind: "wait" | "pace" | "collect"; seconds: number };
  /** It would ask another system. A trial only does that when somebody says so. */
  asks?: FlowRequest;
  /**
   * For a step that sends, when something follows it: the trial goes on with
   * what somebody wrote, or with the last real answer. Or there is none yet.
   */
  answer?: { from: "you" | "last" | "nobody"; at?: string };
  /** What it would write down. */
  logged?: unknown[];
  problems: (FlowProblem & { warning?: boolean })[];
};
export type FlowTrial = {
  /** Whether a message like this comes into the flow at all. */
  taken: boolean;
  wires: Record<string, number>;
  /** `count` is how many messages came to the step, and `visits` has the first ones. */
  steps: Record<string, { count: number; visits: FlowVisit[] }>;
};

export type FlowLive = {
  hours: number;
  /** In these hours. */
  wires: Record<string, number>;
  came: number;
  steps: Record<string, FlowLiveStep>;
  past: { id: string; startedAt: Date; total: number; open: number; stopped: number }[];
};
export type FlowLiveStep = {
  /** In these hours. */
  sent: number;
  /** On the list of what didn't arrive, however old. */
  failed: number;
  /** Tried without success, and tried again soon. */
  trying: number;
  /** Waits in a step that waits. */
  held: number;
  problem?: FlowProblem;
};
/** What another system said to one message. Only the last ones are kept, and not for long. */
export type FlowAnswer = {
  id: string;
  device: StoredMessage["device"] | null;
  at: string;
  /** How long it took, in milliseconds. */
  took: number;
  /** Which try this was. */
  tries: number;
  arrived: boolean;
  status?: number;
  /** As it was written, or the start of it when it is `cut`. */
  text?: string;
  cut?: boolean;
  /** Why it didn't arrive. */
  reason?: string;
  sent?: FlowRequest;
};
/** What a step wrote down. Only the last ones are kept, and not for long. */
export type FlowLogLine = {
  id: string;
  step: string;
  device: StoredMessage["device"] | null;
  topic?: string;
  at: string;
  /** As JSON, or the start of it when it is `cut`. Nothing for a value that wasn't there. */
  text: string;
  /** What was found on the way, as JSON. */
  found?: string;
  cut?: boolean;
};
/** For the list of flows: the last 24 hours, and what is on the list now. */
export type FlowSummary = { came: number; sent: number; failed: number; trying: number };

/** Something that didn't arrive, or stopped at a step. */
export type FlowLost = {
  kind: "delivery" | "run";
  id: string;
  flow: { id: string; name: string; enabled: boolean };
  step: Pick<FlowStep, "id" | "kind" | "title"> | null;
  connection?: string;
  device: StoredMessage["device"] | null;
  topic: string | null;
  receivedAt: Date | null;
  at: Date;
  tries: number;
  problem: FlowProblem;
};

// ---------- connections

/**
 * A service that flows can use, as a JSON file in `src/connections` or in the
 * folder of `HYPHEN_CONNECTIONS`. Hyphen makes the form and the step from it.
 */
export type Service = {
  format: 1;
  name: string;
  title: string;
  about?: string;
  /** What a connection asks for, besides how it signs in. */
  fields?: ServiceField[];
  /** One way to sign in, or a choice. Nothing when the service needs none. */
  signIn?: SignIn | SignIn[];
  actions: ServiceAction[];
};

export const SIGN_INS = ["none", "headers", "bearer", "basic"] as const;
export type SignInKind = (typeof SIGN_INS)[number];
/** Without fields, people name the headers themselves. These values are kept encrypted. */
export type SignIn = { kind: SignInKind; fields?: ServiceField[] };

export const FIELD_KINDS = [
  "text",
  "number",
  "yes-no",
  "choice",
  "secret",
  /** Where a service is: https://example.com/api */
  "address",
  /** What comes after the address: /devices/{{ device.identity }} */
  "path",
  /** For MQTT: readings/{{ device.identity }} */
  "topic",
  /** Names with values, such as headers. */
  "pairs",
  "json",
] as const;
export type ServiceField = {
  key: string;
  title?: string;
  kind?: (typeof FIELD_KINDS)[number];
  choices?: string[];
  optional?: boolean;
  default?: unknown;
  hint?: string;
};

export type ServiceAction = {
  name: string;
  title: string;
  about?: string;
  /** Sending ends a wire, asking brings an answer back. Without this it only sends. */
  uses?: ("send" | "ask")[];
  /** What the step asks for. It can use the message. */
  fields?: ServiceField[];
  /** For a web API. Without this and `publish`, a package does the work. */
  request?: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    /** Headers that the step names itself: "{{ step.headers }}". */
    moreHeaders?: string;
    query?: Record<string, unknown>;
    body?: unknown;
    /** How the body is written. */
    as?: "json" | "form" | "text";
  };
  /** For the message broker of this Hyphen. */
  publish?: { topic: string; message: unknown };
  limits?: { tries?: number; perSecond?: number; seconds?: number };
};
