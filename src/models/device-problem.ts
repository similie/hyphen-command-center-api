import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
  Index,
} from "@similie/ellipsies";
import type { ProblemDetail, ProblemKind } from "./types";

/**
 * Something that stops a device from doing its job. Never about the values
 * that it measures. It is open until `endedAt`, and only once at a time.
 */
@Entity("device_problem", { schema: "public" })
@Index("device_problem_open", ["device", "kind", "sensor"], {
  unique: true,
  where: `"ended_at" IS NULL`,
})
@Index("device_problem_ended", ["endedAt"])
export default class DeviceProblem extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", { onDelete: "CASCADE", name: "device_problem_device" })
  @Column("uuid", { name: "device" })
  public device: string;

  @Column("varchar", { name: "kind" })
  public kind: ProblemKind;

  /** The key in device_sensor when it is about one sensor. */
  @Column("varchar", { name: "sensor", default: "" })
  public sensor: string;

  @Column("jsonb", { name: "detail", default: () => "'{}'" })
  public detail: ProblemDetail;

  /** For a silent device, when it was last heard. */
  @Column("timestamp with time zone", { name: "started_at" })
  public startedAt: Date;

  /** When Hyphen saw it, or saw it again. Emails count from here. */
  @Column("timestamp with time zone", { name: "noticed_at" })
  public noticedAt: Date;

  @Column("timestamp with time zone", { name: "ended_at", nullable: true })
  public endedAt?: Date | null;

  /** Someone in Command Center, so there is no foreign key. */
  @Column("uuid", { name: "taken_by", nullable: true })
  public takenBy?: string | null;

  @Column("varchar", { name: "taken_name", nullable: true })
  public takenName?: string | null;

  @Column("timestamp with time zone", { name: "taken_at", nullable: true })
  public takenAt?: Date | null;

  @Column("timestamp with time zone", { name: "emailed_at", nullable: true })
  public emailedAt?: Date | null;

  /** Listed, but nobody gets an email. */
  @Column("boolean", { name: "quiet", default: false })
  public quiet: boolean;
}
