import { signToken } from "@similie/hyphen-command-server-types";

/** What a device may do with the key it gets for a cloud firmware update. */
export type FirmwareKey = { device: string; build: string };

/** A device that is offline gets the order as long as that. */
export const ORDER_MINUTES = 15;
/** It may take an hour for an update, with every break in it, and the order comes before that. */
export const FIRMWARE_KEY_MINUTES = 90;

/** A key that opens the download of this one build, for this one device. */
export const signFirmwareKey = (device: string, build: string) =>
  signToken({ firmware: { device, build } satisfies FirmwareKey }, `${FIRMWARE_KEY_MINUTES}m`);

/** The same text without its key, for anywhere but the device itself. */
export const withoutFirmwareKey = (text: string) =>
  text.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[hidden]");
