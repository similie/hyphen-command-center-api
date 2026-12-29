/** The questions a condition can ask. */
export const TESTS = [
  "equal",
  "not_equal",
  "above",
  "at_least",
  "below",
  "at_most",
  "one_of",
  "contains",
  "starts_with",
  "there",
  "missing",
] as const;
export type Test = { value: unknown; is: (typeof TESTS)[number]; than?: unknown };
/** They look at one value only. */
export const ALONE = ["there", "missing"];

const asNumber = (value: unknown) =>
  typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
const asText = (value: unknown) =>
  value !== null && typeof value === "object" ? JSON.stringify(value) : String(value ?? "");

/** Devices send numbers as text at times, so "12.0" is the same as 12. */
const same = (a: unknown, b: unknown) => {
  const [x, y] = [asNumber(a), asNumber(b)];
  return Number.isNaN(x) || Number.isNaN(y) ? asText(a) === asText(b) : x === y;
};

export const passes = ({ value, is, than }: Test): boolean => {
  const missing = value === undefined || value === null || value === "";
  switch (is) {
    case "there":
      return !missing;
    case "missing":
      return missing;
    case "equal":
      return same(value, than);
    case "not_equal":
      return !same(value, than);
    case "above":
      return asNumber(value) > asNumber(than);
    case "at_least":
      return asNumber(value) >= asNumber(than);
    case "below":
      return asNumber(value) < asNumber(than);
    case "at_most":
      return asNumber(value) <= asNumber(than);
    case "one_of":
      return [than].flat().some((one) => same(value, one));
    case "contains":
      return Array.isArray(value) ? value.some((one) => same(one, than)) : asText(value).includes(asText(than));
    case "starts_with":
      return asText(value).startsWith(asText(than));
  }
};
