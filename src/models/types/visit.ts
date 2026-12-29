/** What a phone read from a device. Only what fits on one line each. */
export type VisitChecks = {
  /** Whether the app said that the person could leave. */
  ready: boolean;
  /** The firmware. */
  version?: string;
  /** As the device said it over Bluetooth. */
  status: Record<string, string | number | boolean>;
  readings: { label: string; value: number | null; unit?: string }[];
};

/** A function of the device. Its value is left out when it is a secret. */
export type VisitCall = {
  kind: "call";
  name: string;
  value?: string;
  /** Nothing when the link ended before the answer. */
  answer: string | null;
};
/** What is added to a reading on this device, such as the height of a sensor. */
export type VisitOffset = {
  kind: "offset";
  /** The sensor in device_sensor, and its parameter. */
  key: string;
  parameter: string;
  label: string;
  unit?: string;
  /** What the phone knew. Nothing when it wasn't set. */
  from: number | null;
  to: number;
  /** What the person read, such as from a staff gauge. */
  read?: number;
  /** Decided here. Somebody's newer value stays, and is in `now`. */
  saved?: boolean;
  now?: number;
};
export type VisitChange = VisitCall | VisitOffset;
