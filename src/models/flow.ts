import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
  Generated,
  Index,
} from "@similie/ellipsies";
import type {
  FlowDeliveryState,
  FlowDocument,
  FlowProblem,
  FlowRunState,
} from "./types";

/** What people draw. Changing the draft changes nothing that runs. */
@Entity("flow", { schema: "public" })
export class Flow extends EllipsiesBaseModelUUID {
  @Column("varchar", { name: "name" })
  public name: string;

  @Column("text", { name: "notes", nullable: true })
  public notes?: string | null;

  /** Off: no message goes in, and what is under way waits until it is on again. */
  @Column("boolean", { name: "enabled", default: true })
  public enabled: boolean;

  /** Not jsonb, which changes the order of the fields that somebody wrote. */
  @Column("json", { name: "draft" })
  public draft: FlowDocument;

  /** The version that runs. Nothing before it is published once. */
  @Column("uuid", { name: "version", nullable: true })
  public version?: string | null;
}

/** A published drawing. It never changes, so a message finishes in the one it started in. */
@Entity("flow_version", { schema: "public" })
@Index("flow_version_number", ["flow", "number"], { unique: true })
export class FlowVersion extends EllipsiesBaseModelUUID {
  @ForeignKey("Flow", { onDelete: "CASCADE", name: "flow_version_flow" })
  @Column("uuid", { name: "flow" })
  public flow: string;

  @Column("integer", { name: "number" })
  public number: number;

  @Column("json", { name: "document" })
  public document: FlowDocument;

  @Column("varchar", { name: "published_by", nullable: true })
  public publishedBy?: string | null;
}

/** Work that is kept in the database until it is done, in the order it came. */
abstract class Queued extends EllipsiesBaseModelUUID {
  @Generated("increment")
  @Column("bigint", { name: "place" })
  public place: string;

  /** One at a time in a line: the id of a device, or "all". */
  @Column("varchar", { name: "line" })
  public line: string;

  @Column("uuid", { name: "device", nullable: true })
  public device?: string | null;

  /** Not before this. While someone works on it, until when it is theirs. */
  @Column("timestamp with time zone", { name: "due_at", default: () => "now()" })
  public dueAt: Date;

  @Column("integer", { name: "tries", default: 0 })
  public tries: number;

  @Column("timestamp with time zone", { name: "finished_at", nullable: true })
  public finishedAt?: Date | null;
}

/** A message on its way through a flow, or a part of it that waits at a step. */
@Entity("flow_run", { schema: "public" })
@Index("flow_run_open", ["flow", "line", "place"], { where: `"finished_at" IS NULL` })
@Index("flow_run_step", ["flow", "step", "line", "place"], { where: `"step" IS NOT NULL` })
@Index("flow_run_time", ["flow", "createdAt"])
@Index("flow_run_stored", ["flow", "stored"], { where: `"stored" IS NOT NULL` })
@Index("flow_run_joined", ["joined"], { where: `"joined" IS NOT NULL` })
@Index("flow_run_failed", ["flow", "createdAt"], { where: `"state" = 'failed'` })
export class FlowRun extends Queued {
  @ForeignKey("Flow", { onDelete: "CASCADE", name: "flow_run_flow" })
  @Column("uuid", { name: "flow" })
  public flow: string;

  @Column("uuid", { name: "version" })
  public version: string;

  @Column("varchar", { name: "topic", nullable: true })
  public topic?: string | null;

  @Column("timestamp with time zone", { name: "received_at", nullable: true })
  public receivedAt?: Date | null;

  /** The message in "device_streams" that it is about. Nothing when it is about several. */
  @Column("uuid", { name: "stored", nullable: true })
  public stored?: string | null;

  /** Text, because a jsonb column changes the order of the fields. */
  @Column("simple-json", { name: "content" })
  public content: {
    /** Not there for a past message, which is read where it is stored. */
    message?: unknown;
    found?: Record<string, unknown>;
    /** How often a step asked another system already. */
    asked?: number;
    /** Steps that send, but not this one. */
    skip?: string[];
    /** Where it stopped, and with what. From there it goes on when somebody sends it again. */
    stuck?: { step: string; message: unknown; found: Record<string, unknown> }[];
  };

  /** Where it waits. Nothing for a message that just came in. */
  @Column("varchar", { name: "step", nullable: true })
  public step?: string | null;

  /** The run with the message as the device sent it. */
  @Column("uuid", { name: "origin", nullable: true })
  public origin?: string | null;

  /** The run that took this one along, in a step that collects. */
  @Column("uuid", { name: "joined", nullable: true })
  public joined?: string | null;

  @Column("varchar", { name: "state", default: "waiting" })
  public state: FlowRunState;

  /** How many messages went along each wire. */
  @Column("jsonb", { name: "wires", default: () => "'{}'" })
  public wires: Record<string, number>;

  @Column("jsonb", { name: "problems", default: () => "'[]'" })
  public problems: (FlowProblem & { warning?: boolean })[];
}

/** One message for one destination. It is tried again without the others. */
@Entity("flow_delivery", { schema: "public" })
@Index("flow_delivery_open", ["flow", "step", "line", "place"], { where: `"finished_at" IS NULL` })
@Index("flow_delivery_state", ["flow", "state", "createdAt"])
@Index("flow_delivery_run", ["run"])
export class FlowDelivery extends Queued {
  @ForeignKey("Flow", { onDelete: "CASCADE", name: "flow_delivery_flow" })
  @Column("uuid", { name: "flow" })
  public flow: string;

  @Column("uuid", { name: "run" })
  public run: string;

  @Column("varchar", { name: "step" })
  public step: string;

  @Column("uuid", { name: "connection" })
  public connection: string;

  @Column("varchar", { name: "action" })
  public action: string;

  /** What the action needs from the message. Never what signs in. */
  @Column("simple-json", { name: "content" })
  public content: {
    step: Record<string, unknown>;
    message: unknown;
    /** What the steps before it found, for when it goes through the step once more. */
    found?: Record<string, unknown>;
    device: unknown;
    received: unknown;
  };

  @Column("varchar", { name: "state", default: "waiting" })
  public state: FlowDeliveryState;

  @Column("text", { name: "problem", nullable: true })
  public problem?: string | null;
}
