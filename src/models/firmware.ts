import { Column, EllipsiesBaseModelUUID, Entity, Unique } from "@similie/ellipsies";

/** One version of a finished firmware, the same for every board of its kind. */
@Entity("firmware", { schema: "public" })
@Unique("firmware_version", ["software", "version", "board"])
export default class Firmware extends EllipsiesBaseModelUUID {
  @Column("varchar", { name: "software" })
  public software: string;

  @Column("varchar", { name: "version" })
  public version: string;

  /** The kind of board. */
  @Column("varchar", { name: "board" })
  public board: string;

  /** Of the part that goes over the air, with its checksum. */
  @Column("integer", { name: "size" })
  public size: number;

  @Column("varchar", { name: "sha256" })
  public sha256: string;

  /** The line that was signed, and the signature. A board checks both again. */
  @Column("varchar", { name: "signed" })
  public signed: string;

  @Column("varchar", { name: "signature" })
  public signature: string;

  /** Which key signed it. */
  @Column("varchar", { name: "key" })
  public key: string;

  /** "web" when Hyphen fetched it, "file" when somebody loaded it by hand. */
  @Column("varchar", { name: "source" })
  public source: "web" | "file";

  /** Someone in Command Center, so there is no foreign key. */
  @Column("uuid", { name: "person", nullable: true })
  public person?: string | null;

  @Column("varchar", { name: "person_name", nullable: true })
  public personName?: string | null;

  /**
   * The whole file of the release, compressed. Too big to be read by accident.
   * Empty once somebody removed this version, so that it isn't fetched again.
   */
  @Column("bytea", { name: "package", nullable: true, select: false })
  public package?: Buffer | null;
}
