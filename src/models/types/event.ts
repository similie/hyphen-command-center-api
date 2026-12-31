import type { CommandMeta } from "./command";
import type { ProblemDetail, ProblemKind } from "./problem";

export const EVENT_KINDS = ["reading", "heartbeat", "online", "offline", "problem", "answer"] as const;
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
  /** Only for the app that gave the order. */
  app?: string;
  order?: KeptOrder;
};
/** An order to a device as it was at that moment. A later answer can still change it. */
export type KeptOrder = {
  id: string;
  actionType: string;
  actionName: string;
  data: string | null;
  value: string | null;
  state: number;
  sentCount: number;
  sentAt: string | null;
  createdAt: string;
  meta: CommandMeta;
};
