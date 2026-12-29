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

export const FLOW_SOURCES = ["everything", "site", "profile", "device", "sensor"] as const;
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

export type FlowRunState = "waiting" | "working" | "done" | "failed";
export type FlowDeliveryState = "waiting" | "working" | "delivered" | "failed";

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
