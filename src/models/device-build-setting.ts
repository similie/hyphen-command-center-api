import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
  Unique,
} from "@similie/ellipsies";

/**
 * What one device is flashed with instead of the value of its profile, such as
 * the WiFi of its site. Not in "device", because every visitor reads that.
 */
@Entity("device_build_setting", { schema: "public" })
@Unique("device_build_setting_key", ["device", "key"])
export default class DeviceBuildSetting extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", {
    onDelete: "CASCADE",
    name: "device_build_setting_device",
  })
  @Column("uuid", { name: "device" })
  public device: string;

  /** The same name as in the settings of the profile. */
  @Column("varchar", { name: "key" })
  public key: string;

  /** Encrypted, whatever it is. */
  @Column("text", { name: "value" })
  public value: string;

  @Column("varchar", { name: "iv" })
  public iv: string;

  /** It was a password when somebody typed it, so nobody reads it again. */
  @Column("boolean", { name: "secret", default: false })
  public secret: boolean;

  /** Someone in Command Center, so there is no foreign key. */
  @Column("uuid", { name: "person" })
  public person: string;

  @Column("varchar", { name: "person_name" })
  public personName: string;
}
