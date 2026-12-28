import { Column, EllipsiesBaseModelUUID, Entity } from "@similie/ellipsies";

/** Devices that belong together, such as a river, a farm or a city. */
@Entity("site", { schema: "public" })
export default class Site extends EllipsiesBaseModelUUID {
  @Column("varchar", { name: "name" })
  public name: string;

  /** An IANA name, such as "America/Bogota". */
  @Column("varchar", { name: "timezone" })
  public timezone: string;

  @Column("text", { name: "notes", nullable: true })
  public notes?: string | null;
}
