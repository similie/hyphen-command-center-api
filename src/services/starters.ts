import type { QueryRunner } from "@similie/ellipsies";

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
