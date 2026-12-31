import { onlyKnown, refuse } from "../check";

/** What an app wrote behind the question mark. A mistake gets a sentence that says what to change. */
export type Asked = Record<string, unknown>;

/** Every name that isn't known is a typing mistake, and would be ignored without a word. */
export const only = (asked: Asked, ...known: string[]) => onlyKnown(asked, known, "This");

export const textIn = (asked: Asked, name: string): string | undefined => {
  const value = asked[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 1000) return refuse(`"${name}" is one text`);
  return value.trim() || undefined;
};

export const yesNoIn = (asked: Asked, name: string): boolean | undefined => {
  const value = textIn(asked, name);
  if (value === undefined) return undefined;
  return ["true", "false"].includes(value) ? value === "true" : refuse(`"${name}" is true or false`);
};

const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:?\d\d)$/;
export const momentIn = (asked: Asked, name: string): Date | undefined => {
  const value = textIn(asked, name);
  if (value === undefined) return undefined;
  const at = new Date(value);
  return MOMENT.test(value) && Number.isFinite(+at) ? at : refuse(`"${name}" is a moment such as 2026-01-31T12:00:00Z`);
};

export const limitIn = (asked: Asked, usual: number, most: number): number => {
  const value = textIn(asked, "limit");
  if (value === undefined) return usual;
  return /^\d{1,5}$/.test(value) && +value >= 1 && +value <= most ? +value : refuse(`"limit" is a whole number from 1 to ${most}`);
};

/**
 * Where a list goes on. It says after which one, not how many to leave out,
 * so nothing is missed when others are added or go. Only this service reads it.
 */
export const cursorOf = (...after: string[]) => Buffer.from(JSON.stringify(after)).toString("base64url");
export const cursorIn = (asked: Asked, fits: RegExp[]): string[] | undefined => {
  const value = textIn(asked, "cursor");
  if (value === undefined) return undefined;
  try {
    const after = JSON.parse(Buffer.from(value, "base64url").toString());
    const whole = Array.isArray(after) && after.length === fits.length;
    if (whole && after.every((one, i) => typeof one === "string" && fits[i].test(one))) return after;
  } catch {}
  return refuse('"cursor" is the "next" of the answer before, as it was');
};

export type Page<T> = { items: T[]; next: string | null };
/** `rows` has one more than fits, if there is more. */
export const pageOf = <R, T>(
  rows: R[],
  limit: number,
  show: (row: NoInfer<R>) => T,
  after: (row: NoInfer<R>) => string,
): Page<T> => {
  const shown = rows.slice(0, limit);
  return { items: shown.map(show), next: rows.length > limit ? after(shown[limit - 1]) : null };
};
