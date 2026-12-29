import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
  Index,
} from "@similie/ellipsies";
import type { VisitChange, VisitChecks } from "./types";

/**
 * Somebody was at a device with the phone app. The phone makes the id, so a
 * visit that is sent again isn't kept twice.
 */
@Entity("device_visit", { schema: "public" })
@Index("device_visit_ended", ["device", "endedAt"])
export default class DeviceVisit extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", { onDelete: "CASCADE", name: "device_visit_device" })
  @Column("uuid", { name: "device" })
  public device: string;

  /** Someone in Command Center, so there is no foreign key. */
  @Column("uuid", { name: "person" })
  public person: string;

  @Column("varchar", { name: "person_name" })
  public personName: string;

  @Column("timestamp with time zone", { name: "started_at" })
  public startedAt: Date;

  @Column("timestamp with time zone", { name: "ended_at" })
  public endedAt: Date;

  /** For the next person. */
  @Column("text", { name: "note", nullable: true })
  public note?: string | null;

  @Column("jsonb", { name: "checks" })
  public checks: VisitChecks;

  @Column("jsonb", { name: "changes", default: () => "'[]'" })
  public changes: VisitChange[];
}
