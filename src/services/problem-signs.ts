import type {
  HighlightSource,
  ProblemDetail,
  ProblemKind,
  ProblemLimits,
} from "../models/types";
import type { DeviceSensor, DeviceSensorSetting, Highlight } from "../models";

/** What the messages of a device say about its health. Nothing here is saved. */

const MINUTE = 60_000;
const PERCENT = 100;
/** HyphenOS sends 0% when it can't measure a battery. Then this is lower too. */
const NO_BATTERY_VOLTS = 2;
/** What a modem says when it doesn't know. */
const UNKNOWN_SIGNAL = 99;

export type Rules = ReturnType<typeof rulesOf>;
export const rulesOf = (limits: ProblemLimits = {}) => {
  const { offline, battery, no_reading, signal, rolled_back } = limits;
  const below = battery?.below ?? 30;
  return {
    offline: { on: offline?.on !== false },
    battery: {
      on: battery?.on !== false,
      below,
      // A little higher, so it doesn't come and go.
      until: battery?.until ?? (battery?.below === undefined ? 35 : below),
      key: battery?.key ?? "pow.bat",
      unit: battery?.key ? (battery.unit ?? "") : battery?.unit,
    },
    no_reading: { on: no_reading?.on !== false, times: no_reading?.times ?? 3 },
    signal: {
      on: signal?.on !== false,
      below: signal?.below ?? 10,
      minutes: signal?.minutes ?? 60,
      key: signal?.key ?? "cell.sig_q",
      unit: signal?.key ? (signal.unit ?? "") : signal?.unit,
    },
    rolled_back: { on: rolled_back?.on !== false },
  };
};

const asNumber = (value: unknown) => {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !value.trim()) return NaN;
  return Number(value);
};
const measured = (value: unknown) => {
  const number = asNumber(value);
  return Number.isFinite(number) ? number : undefined;
};

export const batteryIn = (values: Map<string, unknown>, { key }: Rules["battery"]) => {
  const value = measured(values.get(key));
  const volts = measured(values.get("pow.v_cel"));
  const missing =
    key === "pow.bat" && value === 0 && volts !== undefined && volts < NO_BATTERY_VOLTS;
  return missing ? undefined : value;
};
export const signalIn = (values: Map<string, unknown>, { key }: Rules["signal"]) => {
  const value = measured(values.get(key));
  return value === UNKNOWN_SIGNAL ? undefined : value;
};

// ---------- sensors
/** The same rule as on the pages of Command Center. */
const isEmpty = (raw: unknown, noReading: HighlightSource["noReading"] = []) =>
  measured(raw) === undefined ||
  noReading.some((none) =>
    typeof none === "number" ? none === asNumber(raw) : none === raw,
  );

/** Two of the same sensor send "vwc_0" and "vwc_1". Command Center has this too. */
const namesFor = (key: string, sensorKey: string, siblings: string[]) => {
  const number = sensorKey.split(":")[1];
  const others = siblings.filter((other) => other !== sensorKey);
  const zeroIsTaken = others.some((other) => other.split(":")[1] === "0");
  return [
    ...(number ? [`${key}_${number}`] : []),
    ...(zeroIsTaken ? [] : [`${key}_0`]),
    key,
  ];
};

type Known = {
  profile?: string | null;
  sensors: Pick<DeviceSensor, "key" | "sensor">[];
  settings: Pick<DeviceSensorSetting, "key" | "overrides">[];
  highlights: Pick<Highlight, "name" | "sources">[];
};
export type Watched = {
  /** The key of the sensor, or "* name" for a value of the device itself. */
  sensor: string;
  parameter: string;
  reading: string;
  /** Not there when this message has nothing about it. */
  empty?: boolean;
};

/** Everything that people highlighted for this device. */
export const watchedIn = (
  values: Map<string, unknown>,
  { profile, sensors, settings, highlights }: Known,
): Watched[] => {
  const found = highlights.flatMap(({ name, sources }) => {
    const mine = sources.flatMap((source) => {
      const keys = sensors
        .filter(({ sensor }) => sensor === source.sensor)
        .map(({ key }) => key);
      return keys.map((sensor) => ({
        sensor,
        source,
        name,
        parameter:
          namesFor(source.key, sensor, keys).find((one) => values.has(one)) ?? source.key,
      }));
    });
    const own = sources
      .filter(
        (source) =>
          source.profile &&
          source.profile === profile &&
          // The sensor knows more about the same value than the profile does.
          !mine.some(({ parameter }) => parameter === source.key),
      )
      .map((source) => ({ sensor: `* ${source.key}`, source, name, parameter: source.key }));
    return [...mine, ...own];
  });
  return found.flatMap(({ sensor, source, name, parameter }) => {
    const setting = settings.find(({ key }) => key === (sensor.startsWith("* ") ? "*" : sensor));
    const own = setting?.overrides[source.key];
    if (own?.show === "hidden") return [];
    // Two sensors under one name: nobody can say which one is empty.
    const shared = found.some(
      (other) =>
        other.sensor !== sensor && other.source === source && other.parameter === parameter,
    );
    return [
      {
        sensor,
        parameter: source.key,
        reading: own?.label ?? source.label ?? name,
        ...(values.has(parameter) &&
          !shared && { empty: isEmpty(values.get(parameter), source.noReading) }),
      },
    ];
  });
};

// ---------- what it adds up to
type Since = { since: number };
/** What has to be remembered from one message to the next. */
export type Memory = {
  battery?: { last: number; unit?: string; low?: Since & { times: number } };
  signal?: { weak?: Since; fine?: Since };
  /** By sensor, then by parameter. */
  empty?: Record<string, Record<string, Since & { times: number }>>;
  running?: string;
};
export type Said = {
  battery?: number;
  solar?: number;
  signal?: number;
  watched?: Watched[];
  running?: string;
  update?: { worked: boolean; build?: string };
};
export type Sign = {
  kind: ProblemKind;
  sensor?: string;
  detail: ProblemDetail;
  /** Not there when it can only bring an open problem up to date. */
  startedAt?: number;
};
export type Verdict = {
  memory: Memory;
  signs: Sign[];
  /** Whether an open problem is over now. */
  isOver: (problem: { kind: ProblemKind; sensor: string }) => boolean;
};

const atMost = (value: number, most: number) => Math.min(value, most);

export const judge = (before: Memory, said: Said, rules: Rules, now: number): Verdict => {
  const memory: Memory = { ...before };
  const signs: Sign[] = [];
  // It speaks, so it isn't silent.
  const over = new Set<string>(["offline"]);
  for (const kind of Object.keys(rules) as ProblemKind[]) {
    if (!rules[kind].on) over.add(kind);
  }
  if (said.running) memory.running = said.running;

  const { battery, signal, watched, update } = said;
  if (battery !== undefined) {
    const { below, until, unit } = rules.battery;
    const low = before.battery?.low;
    memory.battery = {
      last: battery,
      ...(unit !== undefined && { unit }),
      ...(battery < below && {
        low: { since: low?.since ?? now, times: atMost((low?.times ?? 0) + 1, PERCENT) },
      }),
    };
    if (battery >= until) over.add("battery");
    // Between the two limits an open one goes on, with the new value.
    const { low: still } = memory.battery;
    if (rules.battery.on && battery < until && (still ? still.times > 1 : true)) {
      signs.push({
        kind: "battery",
        detail: { value: battery, below, unit, solar: said.solar },
        startedAt: still?.since,
      });
    }
  }

  if (signal !== undefined) {
    const { below, minutes, unit } = rules.signal;
    const isWeak = signal < below;
    const same = isWeak ? before.signal?.weak : before.signal?.fine;
    const since = same?.since ?? now;
    const long = now - since >= minutes * MINUTE;
    memory.signal = isWeak ? { weak: { since } } : { fine: { since } };
    if (!isWeak && long) over.add("signal");
    if (rules.signal.on && !(long && !isWeak)) {
      signs.push({
        kind: "signal",
        detail: { value: signal, below, unit },
        startedAt: isWeak && long ? since : undefined,
      });
    }
  }

  const sensorsKnown = watched && new Set(watched.map(({ sensor }) => sensor));
  if (watched && rules.no_reading.on) {
    const empty: NonNullable<Memory["empty"]> = {};
    for (const { sensor, parameter, ...one } of watched) {
      const last = before.empty?.[sensor]?.[parameter];
      const next =
        one.empty === undefined
          ? last
          : one.empty
            ? { since: last?.since ?? now, times: atMost((last?.times ?? 0) + 1, 100) }
            : undefined;
      if (next) (empty[sensor] ??= {})[parameter] = next;
    }
    memory.empty = empty;
    for (const sensor of sensorsKnown!) {
      const silent = watched.filter(
        (one) =>
          one.sensor === sensor &&
          (empty[sensor]?.[one.parameter]?.times ?? 0) >= rules.no_reading.times,
      );
      if (silent.length) {
        signs.push({
          kind: "no_reading",
          sensor,
          detail: { readings: [...new Set(silent.map(({ reading }) => reading))] },
          startedAt: Math.min(...silent.map((one) => empty[sensor][one.parameter].since)),
        });
      } else if (watched.some((one) => one.sensor === sensor && one.empty === false)) {
        over.add(`no_reading ${sensor}`);
      }
    }
  }

  if (update?.worked) over.add("rolled_back");
  else if (update && rules.rolled_back.on) {
    signs.push({
      kind: "rolled_back",
      detail: { build: update.build, running: memory.running },
      startedAt: now,
    });
  }

  return {
    memory,
    signs,
    isOver: ({ kind, sensor }) =>
      over.has(kind) ||
      over.has(`${kind} ${sensor}`) ||
      // Nobody highlights it any more, or the sensor is gone.
      (kind === "no_reading" && !!sensorsKnown && !sensorsKnown.has(sensor)),
  };
};
