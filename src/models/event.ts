import {
  BaseEntity,
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "@similie/ellipsies";
import type { EventDetail, EventKind } from "./types";

/**
 * What happened in the fleet, in one order for everybody, so that a program
 * that listens can say after which one it goes on. It is kept for 30 days.
 * There is one for each message, so it only points to what is stored already.
 */
@Entity("event", { schema: "public" })
@Index("event_turns", ["device", "place"], { where: `"kind" IN ('online', 'offline')` })
export class Event extends BaseEntity {
  /** Only `src/services/events.ts` writes here. It makes sure that a lower one never comes later. */
  @PrimaryGeneratedColumn({ type: "bigint", name: "place" })
  public place: string;

  @Column("varchar", { name: "kind" })
  public kind: EventKind;

  /** Without a foreign key, which would cost time at every message. */
  @Column("uuid", { name: "device" })
  public device: string;

  /** In device_streams, for a reading or a heartbeat. */
  @Column("uuid", { name: "message", nullable: true })
  public message?: string | null;

  /** How it was at that moment, for what changes later. */
  @Column("jsonb", { name: "detail", nullable: true })
  public detail?: EventDetail | null;

  @Column("timestamp with time zone", { name: "created_at" })
  public createdAt: Date;
}

/** Where a program is that listens. An app can have several, each with a name. */
@Entity("event_listener", { schema: "public" })
@Index("event_listener_name", ["app", "name"], { unique: true })
export class EventListener extends EllipsiesBaseModelUUID {
  /** In Command Center. */
  @Column("uuid", { name: "app" })
  public app: string;

  @Column("varchar", { name: "name" })
  public name: string;

  /** Which running program has it. A new one takes it over. */
  @Column("varchar", { name: "holder" })
  public holder: string;

  /** It is done with everything up to here. */
  @Column("bigint", { name: "place" })
  public place: string;

  /** It got everything up to here, so it can't be done with more than that. */
  @Column("bigint", { name: "given" })
  public given: string;

  @Column("timestamp with time zone", { name: "heard_at" })
  public heardAt: Date;

  /** Up to here events were removed because they were too old. When it is after `place`, it missed some. */
  @Column("bigint", { name: "lost_place", nullable: true })
  public lostPlace?: string | null;

  @Column("timestamp with time zone", { name: "lost_from", nullable: true })
  public lostFrom?: Date | null;

  @Column("timestamp with time zone", { name: "lost_to", nullable: true })
  public lostTo?: Date | null;
}
