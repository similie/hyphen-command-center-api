export const HIGHLIGHT_DISPLAYS = ["line", "bar", "number"] as const;
export type HighlightDisplay = (typeof HIGHLIGHT_DISPLAYS)[number];

/** Temperature has an average, a lowest and a highest. Rain is added up. */
export const OVER_TIME = ["average", "total"] as const;
export type OverTime = (typeof OVER_TIME)[number];

/** Where a highlight comes from: one device profile or one sensor. */
export type HighlightSource = {
  profile?: string;
  sensor?: string;
  /** The parameter in the message. "a.b" is b inside a. */
  key: string;
  /** Instead of the name of the highlight, when a device has several. */
  label?: string;
  /** Shown value = raw * scale + offset. What is stored never changes. */
  scale?: number;
  offset?: number;
  /** What to call the offset when it differs per device, such as a height. */
  ask?: string;
  /** Raw values that mean the sensor gave no reading. */
  noReading?: (number | string)[];
};

/** What one device shows differently, by parameter. */
export type SettingOverrides = Record<
  string,
  {
    show?: HighlightDisplay | "hidden";
    label?: string;
    scale?: number;
    offset?: number;
  }
>;
