import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
  Unique,
} from "@similie/ellipsies";
import type { SettingOverrides } from "./types";

/** The key for values that come from the profile of a device, not a sensor. */
export const FROM_PROFILE = "*";

/**
 * How one device shows a sensor. Not in device_sensor: those rows are made
 * again every time a device reports its list of sensors.
 */
@Entity("device_sensor_setting", { schema: "public" })
@Unique("device_sensor_setting_key", ["device", "key"])
export default class DeviceSensorSetting extends EllipsiesBaseModelUUID {
  @ForeignKey("Device", {
    onDelete: "CASCADE",
    name: "device_sensor_setting_device",
  })
  @Column("uuid", { name: "device" })
  public device: string;

  /** The same key as in device_sensor. */
  @Column("varchar", { name: "key" })
  public key: string;

  @Column("varchar", { name: "nickname", nullable: true })
  public nickname?: string | null;

  @Column("jsonb", { name: "overrides", default: () => "'{}'" })
  public overrides: SettingOverrides;
}
