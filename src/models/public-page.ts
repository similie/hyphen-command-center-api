import { Column, EllipsiesBaseModelUUID, Entity, ForeignKey, Unique } from "@similie/ellipsies";

/** A value on the page, by the id that Command Center has for it. */
export type PublicReading = {
  /** The highlight, the sensor on the device and the parameter, with a space between them. */
  id: string;
  /** What the people who read the page call it. */
  name?: string;
};

/**
 * What anybody with the link may see of one device. Not in "device", because a
 * device has one only when somebody made it.
 */
@Entity("public_page", { schema: "public" })
@Unique("public_page_device", ["device"])
@Unique("public_page_key", ["key"])
export default class PublicPage extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", { onDelete: "CASCADE", name: "public_page_device_id" })
  @Column("uuid", { name: "device" })
  public device: string;

  /** The end of its link. It stays when the page is closed, because it can be on a printed code. */
  @Column("varchar", { name: "key" })
  public key: string;

  @Column("boolean", { name: "open", default: false })
  public open: boolean;

  @Column("varchar", { name: "title" })
  public title: string;

  @Column("text", { name: "about", nullable: true })
  public about?: string | null;

  /** In the order of the page. */
  @Column("jsonb", { name: "readings", default: () => "'[]'" })
  public readings: PublicReading[];
}
