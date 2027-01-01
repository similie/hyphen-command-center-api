import { BaseEntity, Column, EllipsiesBaseModelUUID, Entity, ForeignKey, Index, PrimaryColumn } from "@similie/ellipsies";

/**
 * Filling in the hours of one device. When something changes that the hours
 * depend on, another one starts beside it and takes its place once it is done,
 * so nobody sees half of them. The one without a device only has a place.
 */
@Entity("reading_fill", { schema: "public" })
@Index("reading_fill_device", ["device"])
export class ReadingFill extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", { onDelete: "CASCADE", name: "reading_fill_device_id" })
  @Column("uuid", { name: "device", nullable: true })
  public device?: string | null;

  /** In the row of events. Of a device: what came later isn't taken from the stored messages. Of none: everything up to here is counted. */
  @Column("bigint", { name: "place" })
  public place: string;

  /** Its hours start at the full hour on a clock there, which isn't a full hour of UTC everywhere. */
  @Column("varchar", { name: "zone", default: "UTC" })
  public zone: string;

  /** Values that can mean "no reading". They are counted by themselves, so each highlight can still decide. */
  @Column("float8", { name: "apart", array: true, default: () => "'{}'" })
  public apart: number[];

  /** The last stored message that it took. */
  @Column("timestamp with time zone", { name: "upto_at", nullable: true })
  public uptoAt?: Date | null;

  @Column("uuid", { name: "upto_id", nullable: true })
  public uptoId?: string | null;

  @Column("timestamp with time zone", { name: "done_at", nullable: true })
  public doneAt?: Date | null;
}

/** How often, the sum, the lowest and the highest. Then how often each value that can mean "no reading". */
export type Counted = [number, number, number | null, number | null, Record<string, number>?];

/**
 * One hour of one device, by the names in its messages and before they get a
 * meaning. So a highlight can change and the hours stay as they are.
 */
@Entity("reading_hour", { schema: "public" })
export class ReadingHour extends BaseEntity {
  @ForeignKey("ReadingFill", { onDelete: "CASCADE", name: "reading_hour_fill" })
  @PrimaryColumn("uuid", { name: "fill", primaryKeyConstraintName: "reading_hour_id" })
  public fill: string;

  @PrimaryColumn("timestamp with time zone", { name: "hour", primaryKeyConstraintName: "reading_hour_id" })
  public hour: Date;

  @Column("integer", { name: "readings" })
  public readings: number;

  /** A short mark of each reading, because some devices send one more than once. */
  @Column("integer", { name: "seen", array: true })
  public seen: number[];

  /** The messages that came in after the hour was over. */
  @Column("uuid", { name: "late", array: true })
  public late: string[];

  @Column("jsonb", { name: "values" })
  public values: Record<string, Counted>;
}
