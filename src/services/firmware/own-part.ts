import { crc32 } from "node:zlib";

/**
 * What belongs to one board: its id, certificates, server, WiFi and so on. It is
 * kept beside the firmware, so that every board can run the same one. The form
 * is written down in include/OwnRecord.h of HyphenConnect.
 */
export type OwnValue = [name: string, value: string];

const COPY = 0x4000;
/** Two copies, at the very end of the file area. */
export const OWN_AREA = 2 * COPY;

const number32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

export const ownRecord = (values: OwnValue[], number = 1) => {
  const zero = Buffer.alloc(1);
  const entries = Buffer.concat(
    values.flatMap(([name, value]) => {
      const bytes = Buffer.from(value);
      return [Buffer.from(name), zero, number32(bytes.length), bytes, zero];
    }),
  );
  const head = Buffer.concat([number32(number), number32(entries.length)]);
  const sum = number32(crc32(entries, crc32(head)));
  return Buffer.concat([Buffer.from("HyphenOw"), head, sum, entries]);
};

/** Ready to be written at the end of the file area. Empty when it doesn't fit. */
export const ownArea = (values: OwnValue[]) => {
  const record = ownRecord(values);
  if (record.length > COPY) return undefined;
  const area = Buffer.alloc(OWN_AREA, 0xff);
  record.copy(area, 0);
  record.copy(area, COPY);
  return area;
};

/** Where that is, in the partition table that comes with a firmware. */
export const ownAddress = (table: Buffer) => {
  for (let at = 0; at + 32 <= table.length && table.readUInt16LE(at) === 0x50aa; at += 32) {
    const [type, kind] = table.subarray(at + 2, at + 4);
    const size = table.readUInt32LE(at + 8);
    if (type === 1 && kind === 0x82 && size >= OWN_AREA) {
      return table.readUInt32LE(at + 4) + size - OWN_AREA;
    }
  }
};

/** What HyphenConnect and HyphenOS call a value, by the name it has in a build. */
const NAMES: Record<string, string> = {
  MQTT_IOT_ENDPOINT: "broker",
  MQTT_IOT_PORT: "port",
  MQTT_TOPIC_BASE: "topics",
  CELLULAR_APN: "apn",
  GSM_SIM_PIN: "sim_pin",
  DEFAULT_WIFI_SSID: "wifi_ssid",
  DEFAULT_WIFI_PASS: "wifi_pass",
  HYPHEN_WIFI_AP_ENABLE: "ap",
  HYPHEN_WIFI_AP_PASS: "ap_pass",
  CONNECTION_TYPE: "connection",
  HYPHEN_CAM_HOST: "cam_host",
  HYPHEN_CAM_PORT: "cam_port",
  HYPHEN_WSS_HOST: "wss_host",
  HYPHEN_WSS_PORT: "wss_port",
  HYPHEN_WSS_PATH: "wss_path",
  HYPHEN_WSS_INSECURE: "wss_insecure",
};
/** A board tries these and goes back when they don't work. It refuses all others. */
const OVER_THE_AIR = new Set([
  "wifi_ssid",
  "wifi_pass",
  "apn",
  "connection",
  "ap",
  "ap_pass",
  "cam_host",
  "cam_port",
  "wss_host",
  "wss_port",
  "wss_path",
  "wss_insecure",
]);

// -D NAME=\"text\", -D NAME=\"text with spaces\" or -D NAME=5
const DEFINE = /(?:^|\s)-D\s*(\w+)=(?:\\"(.*?)\\"|'\\?"(.*?)\\?"'|(\S*))/g;

/**
 * The values in the script of a profile, still with the names of its settings
 * in them, such as {config.apn}. So nobody has to say twice which is which.
 */
export const valuesInScript = (script: string): OwnValue[] => {
  const found = new Map<string, string>();
  for (const line of script.split("\n")) {
    if (/^\s*[;#]/.test(line)) continue;
    for (const [, macro, quoted, alsoQuoted, bare] of line.replace(/\s;.*$/, "").matchAll(DEFINE)) {
      if (Object.hasOwn(NAMES, macro)) found.set(NAMES[macro], quoted ?? alsoQuoted ?? bare);
    }
  }
  return [...found];
};

const NUMBERS = new Set(["port", "connection", "ap", "cam_port", "wss_port", "wss_insecure"]);
/** A board only has texts. What a build takes as true or false is 1 or 0 there. */
export const asBoardValue = (name: string, value: unknown) => {
  const text = String(value ?? "").trim();
  if (!NUMBERS.has(name)) return String(value ?? "");
  if (text === "true" || text === "false") return text === "true" ? "1" : "0";
  return /^\d{1,5}$/.test(text) ? text : undefined;
};

/** The settings of a profile that can change over the air, with the board's name for each. */
export const settingsOverTheAir = (script: string) =>
  Object.fromEntries(
    valuesInScript(script).flatMap(([name, value]) => {
      const setting = /^\{\s*config\.(\w+)\s*\}$/.exec(value)?.[1];
      return setting && OVER_THE_AIR.has(name) ? [[setting, name]] : [];
    }),
  );
