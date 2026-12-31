import type { ProblemDetail, ProblemKind } from "./problem";

export const EVENT_KINDS = ["reading", "heartbeat", "online", "offline", "problem"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type EventDetail = {
  /** When a device was last heard, at the moment that it went offline or came back. */
  heardAt?: string;
  problem?: {
    id: string;
    kind: ProblemKind;
    startedAt: string;
    endedAt: string | null;
    detail: ProblemDetail;
  };
};
