import type { VisitChange, VisitChecks } from "../models/types";
import { filled, isId, isObject, number, onlyKnown, optionalText, refuse, text } from "./check";

const VISIT = ["id", "device", "startedAt", "endedAt", "note", "checks", "changes"];
const CHECKS = ["ready", "version", "status", "readings"];
const CALL = ["kind", "name", "value", "answer"];
const OFFSET = ["kind", "key", "parameter", "label", "unit", "from", "to", "read"];

/** Someone may leave a space in the field. */
const isBlank = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && !value.trim());

const moment = (value: unknown, what: string) => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? refuse(`When the visit ${what} is missing`) : at;
};
/** The clock of a phone can be wrong, but a visit is never in the future. */
const times = (from: unknown, to: unknown) => {
  const [started, ended] = [moment(from, "started"), moment(to, "ended")];
  if (ended < started) refuse("The visit ended before it started");
  const early = Math.max(0, ended - Date.now());
  return { startedAt: new Date(started - early), endedAt: new Date(ended - early) };
};

const checkStatus = (value: unknown) => {
  if (!isObject(value)) return refuse("The checks have no status");
  const all = Object.entries(value);
  const plain = (one: unknown) =>
    typeof one === "boolean" ||
    (typeof one === "string" && one.length <= 100) ||
    Number.isFinite(one);
  if (all.length > 50 || !all.every(([key, one]) => key.length <= 50 && plain(one))) {
    refuse("The status in the checks can only have short values");
  }
  return value as VisitChecks["status"];
};

const checkChecks = (value: unknown): VisitChecks => {
  if (!isObject(value)) return refuse("The checks are missing");
  onlyKnown(value, CHECKS, "The checks");
  const { ready, readings } = value;
  if (typeof ready !== "boolean") refuse("The checks don't say if the device was ready");
  if (!Array.isArray(readings) || readings.length > 200) {
    return refuse("The readings must be a list of at most 200");
  }
  return filled({
    ready: ready as boolean,
    version: optionalText(value.version, "The firmware"),
    status: checkStatus(value.status),
    readings: readings.map((one) => {
      if (!isObject(one)) return refuse("The readings must be a list");
      onlyKnown(one, ["label", "value", "unit"], "A reading");
      return filled({
        label: text(one.label, "The name of a reading", 200),
        value: one.value === null ? null : number(one.value, "A reading"),
        unit: optionalText(one.unit, "The unit", 20),
      });
    }),
  });
};

const checkChange = (value: unknown): VisitChange => {
  if (isObject(value) && value.kind === "call") {
    onlyKnown(value, CALL, "A change");
    return filled({
      kind: "call" as const,
      name: text(value.name, "The function", 200),
      value: optionalText(value.value, "The value", 1000),
      answer: optionalText(value.answer, "The answer", 1000) ?? null,
    });
  }
  if (isObject(value) && value.kind === "offset") {
    onlyKnown(value, OFFSET, "A change");
    return filled({
      kind: "offset" as const,
      key: text(value.key, "The sensor", 200),
      parameter: text(value.parameter, "The parameter", 200),
      label: text(value.label, "The name of the reading", 200),
      unit: optionalText(value.unit, "The unit", 20),
      from: value.from === null ? null : number(value.from, "The earlier value"),
      to: number(value.to, "The new value"),
      read: value.read === undefined ? undefined : number(value.read, "What was read"),
    });
  }
  return refuse("There is no such kind of change");
};

export const checkVisit = (value: unknown) => {
  if (!isObject(value)) return refuse("The visit is missing");
  onlyKnown(value, VISIT, "A visit");
  if (!isId(value.id)) refuse("The visit has no id");
  if (!isId(value.device)) refuse("Say which device");
  const { changes } = value;
  if (!Array.isArray(changes) || changes.length > 200) {
    return refuse("The changes must be a list of at most 200");
  }
  return {
    id: value.id as string,
    device: value.device as string,
    ...times(value.startedAt, value.endedAt),
    note: isBlank(value.note) ? null : text(value.note, "The note", 5000),
    checks: checkChecks(value.checks),
    changes: changes.map(checkChange),
  };
};
