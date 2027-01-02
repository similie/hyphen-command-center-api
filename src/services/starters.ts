import type { QueryRunner } from "@similie/ellipsies";
import type { CommandInput } from "../models/types";

/**
 * What a new install starts with, so that Hyphen's own hardware works at once.
 * These are ordinary records. They are written once, and never put back after
 * somebody changes or deletes them. Other fleets make their own.
 */
const SENSORS = [
  {
    id: "0ce53b1e-c885-46f1-a8f0-0b7ce4d73ad8",
    name: "ATMOS41",
    identity: "all_weather",
    description: "A multi-parameter sensor for environmental data collection",
    max: 1,
    type: "sdi-12",
  },
  {
    id: "899dfa1c-979f-4b63-a731-b504501b5cfb",
    name: "TEROS11",
    identity: "soil_moisture",
    description: "A soil moisture and soil temperature sensor from Meter",
    max: 8,
    type: "sdi-12",
  },
  {
    id: "75b46c85-ceea-4dc8-9941-4b36e3821454",
    name: "Elemental Battery",
    identity: "battery",
    description:
      "Hyphen Elemental 4050 XR (8.4v) or 4060 XR (12.6v) battery system on I2C",
    max: 1,
    type: "i2c",
  },
];

/** The parameters and units come from the drivers in HyphenOS. */
const HIGHLIGHTS: [
  name: string,
  unit: string,
  decimals: number,
  show: string,
  sensor: string,
  source: { key: string; scale?: number },
][] = [
  ["Air temperature", "°C", 1, "line", "all_weather", { key: "t" }],
  // The amount since the message before, whatever the interval is.
  ["Rain", "mm", 1, "bar", "all_weather", { key: "pre" }],
  ["Humidity", "%", 0, "line", "all_weather", { key: "h", scale: 100 }],
  ["Wind speed", "m/s", 1, "line", "all_weather", { key: "ws" }],
  ["Wind gust", "m/s", 1, "number", "all_weather", { key: "gws" }],
  ["Air pressure", "kPa", 1, "number", "all_weather", { key: "p" }],
  ["Solar radiation", "W/m²", 0, "number", "all_weather", { key: "sol" }],
  // The driver sends a percentage already.
  ["Soil moisture", "%", 0, "line", "soil_moisture", { key: "vwc" }],
  ["Soil temperature", "°C", 1, "line", "soil_moisture", { key: "s_t" }],
  ["Battery charge", "%", 0, "number", "battery", { key: "bat" }],
  ["Solar voltage", "V", 2, "number", "battery", { key: "s_v" }],
];

/** HyphenOS sends this when a sensor doesn't answer. */
const NO_READING = [-9999];

export const addStartingSensors = async (db: QueryRunner) => {
  for (const { id, name, identity, description, max, type } of SENSORS) {
    await db.query(
      `INSERT INTO "sensor" ("id", "name", "identity", "description", "max", "sensor_type", "created_at", "updated_at")
       VALUES ($1, $2, $3, $4, $5, $6, now(), now()) ON CONFLICT DO NOTHING`,
      [id, name, identity, description, max, type],
    );
  }
};

/** Only for the sensors that this install has. */
export const addStartingHighlights = async (db: QueryRunner) => {
  const sensors: { id: string; identity: string }[] = await db.query(
    `SELECT "id", "identity" FROM "sensor"`,
  );
  let position = 0;
  for (const [name, unit, decimals, show, identity, source] of HIGHLIGHTS) {
    const sensor = sensors.find((s) => s.identity === identity);
    if (!sensor) continue;
    const sources = [{ sensor: sensor.id, ...source, noReading: NO_READING }];
    await db.query(
      `INSERT INTO "highlight" ("name", "unit", "decimals", "show", "position", "sources", "created_at", "updated_at")
       VALUES ($1, $2, $3, $4, $5, $6, now(), now()) ON CONFLICT DO NOTHING`,
      [name, unit, decimals, show, position++, JSON.stringify(sources)],
    );
  }
};

/** Weather is much the same a little further on. A battery isn't. */
export const addStartingLayers = async (db: QueryRunner) => {
  const sensors: { id: string }[] = await db.query(
    `SELECT "id" FROM "sensor" WHERE "identity" = 'all_weather'`,
  );
  for (const { id } of sensors) {
    for (const key of ["t", "pre"]) {
      await db.query(
        `UPDATE "highlight" SET "on_map" = true WHERE "sources" @> $1::jsonb`,
        [JSON.stringify([{ sensor: id, key }])],
      );
    }
  }
};

type Described = {
  input?: CommandInput;
  description?: string;
  /** [answer, reason] */
  refusals?: [string, string][];
  repeat?: boolean;
  confirm?: string;
  listed?: boolean;
};
const whole = (min?: number, max?: number, unit?: string): CommandInput => ({
  kind: "number",
  ...(min !== undefined && { min }),
  ...(max !== undefined && { max }),
  whole: true,
  ...(unit && { unit }),
});
const choice = (labels: Record<string, string>): CommandInput => ({
  kind: "choice",
  choices: Object.entries(labels).map(([value, label]) => ({ value, label })),
});
const none: CommandInput = { kind: "none" };

/** What HyphenOS 0.1.2 does and answers, read in its source. */
const FUNCTIONS: Record<string, Described> = {
  setPublicationInterval: {
    description: "How often the device sends its readings",
    input: whole(1, 15, "minutes"),
    refusals: [["0", "It takes whole minutes from 1 to 15"]],
    repeat: true,
  },
  setTimezone: {
    description:
      "The clock of the device, in hours from UTC. Parts such as 5.5 or 5.75 need HyphenOS 0.1.6",
    input: { kind: "number", min: -12, max: 14, unit: "hours" },
    refusals: [["-1", "It takes hours from -12 to 14, in quarters"]],
    repeat: true,
  },
  forgetPhones: {
    description: "Every phone needs the Bluetooth code again",
    input: none,
    repeat: true,
  },
  setLowPowerMode: {
    description:
      "0 keeps the radio on, -1 follows the battery, any other number is the minutes that the radio is off",
    input: whole(-1),
    repeat: true,
  },
  setMaintenanceMode: {
    description: "Marks the readings as maintenance, so that nobody acts on them",
    input: choice({ "1": "On", "0": "Off" }),
    refusals: [["-1", "It takes 0 or 1"]],
    repeat: true,
  },
  setBatterySleepThreshold: {
    description: "The device keeps this value. HyphenOS 0.1.2 does nothing with it.",
    input: { kind: "number" },
    repeat: true,
  },
  setWifi: {
    description: "Adds a WiFi network",
    input: { kind: "text", hint: "name|password", secret: true },
    refusals: [
      ["0", "It couldn't save the network. Write it as name|password"],
      ["-1", "This firmware has no WiFi"],
    ],
  },
  setSimPin: {
    description: "The PIN of the SIM card",
    input: { kind: "text", secret: true },
    refusals: [
      ["0", "The modem didn't take the PIN"],
      ["-1", "This firmware has no cellular"],
    ],
    confirm: "The modem restarts. A SIM card locks itself after a few wrong PINs.",
  },
  setApn: {
    description: "The APN of the mobile network",
    input: { kind: "text" },
    refusals: [
      ["-1", "The APN is fixed when the firmware is built"],
      ["-2", "This is not an APN"],
      ["-3", "The device is still trying other settings or new firmware"],
      ["-4", "The device hasn't saved its settings yet. Try again later"],
      ["-5", "The device couldn't save it"],
    ],
    confirm:
      "The device restarts and tries it. Leave it switched on. If it isn't online after 30 minutes, the old APN comes back.",
  },
  getPosition: {
    description:
      "Finds where the device is, with the GPS of its modem, and puts it there on the map. It looks for up to 3 minutes and needs a GPS antenna with a view of the sky",
    input: none,
    refusals: [
      ["-1", "The device has no modem, or uses WiFi only"],
      ["-2", "The device is taking new firmware. Try again later"],
    ],
    repeat: true,
  },
  reboot: {
    description: "Restarts the device",
    input: none,
    confirm: "The device goes offline and reports again once it has started.",
  },
  restoreDefaults: {
    description: "Puts the settings of the device and its sensors back",
    input: none,
    confirm: "The settings and calibrations on the device are lost.",
  },
  clearAllDevices: {
    description: "Takes every sensor off the device",
    input: { kind: "text", hint: "DELETE" },
    refusals: [["-1", "It only takes the word DELETE"]],
    confirm: "The device loses all its sensors and restarts.",
  },
  addDevice: {
    description: "Adds a sensor",
    input: { kind: "text" },
    refusals: [
      ["0", "The sensor couldn't be started"],
      ["-1", "The device has this sensor already"],
      ["-2", "The device can't hold more sensors"],
      ["-3", "The firmware doesn't know this sensor, or can't use it on this pin"],
      ["-4", "A sensor was just removed. Try again after the device has restarted"],
    ],
    listed: false,
  },
  removeDevice: {
    description: "Removes a sensor",
    input: { kind: "text" },
    refusals: [["-1", "The device doesn't have this sensor"]],
    listed: false,
  },
  showDevices: {
    description: "Sends the list of sensors",
    input: none,
    refusals: [["0", "The device couldn't send its list"]],
    repeat: true,
    listed: false,
  },
  changeSettings: {
    description: "Tries other settings, such as the WiFi, and goes back when they don't work",
    input: { kind: "text", secret: true },
    refusals: [
      ["-1", "The device couldn't read the order"],
      ["-2", "The device can't use one of these settings"],
      ["-3", "The device is still trying other settings or new firmware"],
      ["-4", "The settings of this device are built into its firmware"],
      ["-5", "The device couldn't save them"],
    ],
    listed: false,
  },
  otaUpdate: {
    description: "Starts a firmware update",
    input: { kind: "text" },
    listed: false,
  },
  "setDistanceAsDigital*": {
    description: "How a level sensor is connected",
    input: choice({ "1": "Digital", "0": "Analog" }),
    refusals: [["0", "It takes 0 or 1"]],
    repeat: true,
  },
  "setDistanceCalibration*": {
    description: "What the readings of a level sensor are multiplied by",
    input: { kind: "number" },
    refusals: [["0", "It can't be 0"]],
    repeat: true,
  },
  "setCalibrationFactor*": {
    description: "The calibration factor of a flow meter",
    input: { kind: "number" },
    refusals: [["0", "It can't be 0"]],
    repeat: true,
  },
  "setCalibrationDifference*": {
    description: "The calibration difference of a flow meter",
    input: { kind: "number" },
    refusals: [["0", "It can't be 0"]],
    repeat: true,
  },
  "clearTotalFlow*": {
    description: "Sets the total of a flow meter to 0",
    input: { kind: "text", hint: "DELETE" },
    refusals: [["0", "It only takes the word DELETE"]],
    confirm: "The total that the device has counted is lost.",
  },
};
const VARIABLES: Record<string, Described> = {
  publicationInterval: { description: "How often it sends", input: whole(undefined, undefined, "minutes") },
  timezone: { description: "Its clock, from UTC", input: { kind: "number", unit: "hours" } },
  lowPowerMode: { description: "0 is radio on, -1 follows the battery, others are minutes off" },
  "isDistanceDigital*": {
    description: "How a level sensor is connected",
    input: choice({ "1": "Digital", "0": "Analog" }),
  },
};

/** All of them, or only some `later` ones. What an install has already stays as it is. */
/** HyphenOS 0.2.0 can change its APN. What somebody wrote about it here themselves stays. */
export const describeNewApn = async (db: QueryRunner) => {
  const { refusals, confirm } = FUNCTIONS.setApn;
  const asRows = (all: typeof refusals) =>
    JSON.stringify((all ?? []).map(([answer, reason]) => ({ answer, reason })));
  await db.query(
    `UPDATE "command_description" SET "refusals" = $1, "confirm" = coalesce("confirm", $2), "updated_at" = now()
     WHERE "profile" IS NULL AND "type" = 'Function' AND "name" = 'setApn' AND "refusals" = $3::jsonb`,
    [asRows(refusals), confirm, asRows(refusals!.slice(0, 1))],
  );
};

export const addStartingCommands = async (db: QueryRunner, later?: string[]) => {
  const there: { name: string }[] = later
    ? await db.query(`SELECT "name" FROM "command_description" WHERE "profile" IS NULL`)
    : [];
  const known = new Set(there.map(({ name }) => name));
  for (const [type, all] of [["Function", FUNCTIONS], ["Variable", VARIABLES]] as const) {
    for (const [name, about] of Object.entries(all)) {
      if ((later && !later.includes(name)) || known.has(name)) continue;
      const { input = { kind: "text" }, refusals = [], repeat, confirm, listed } = about;
      await db.query(
        `INSERT INTO "command_description" ("type", "name", "description", "input", "refusals", "repeat", "confirm", "listed", "created_at", "updated_at")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())`,
        [
          type,
          name,
          about.description,
          JSON.stringify(input),
          JSON.stringify(refusals.map(([answer, reason]) => ({ answer, reason }))),
          !!repeat,
          confirm ?? null,
          listed ?? true,
        ],
      );
    }
  }
};
