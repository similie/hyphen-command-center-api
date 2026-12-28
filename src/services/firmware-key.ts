import { signToken } from "@similie/hyphen-command-server-types";

/** What a device may do with the key it gets for a cloud firmware update. */
export type FirmwareKey = { device: string; build: string };

/** A key that opens the download of this one build, for this one device. */
export const signFirmwareKey = (device: string, build: string) =>
  signToken({ firmware: { device, build } satisfies FirmwareKey }, "15m");

/** The same text without its key, for anywhere but the device itself. */
export const withoutFirmwareKey = (text: string) =>
  text.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[hidden]");
