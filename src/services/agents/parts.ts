/**
 * Assistants read a limited amount: some cut an answer at 8,000 characters or
 * 16,000 bytes. So a long list comes in parts, and says where the next starts.
 */
const ROOM = 7_500;

export const sizeOf = (value: unknown) => {
  const text = JSON.stringify(value) ?? "";
  return Math.max(text.length, Buffer.byteLength(text) / 2);
};

/** As many as fit, and always at least one. */
export const thoseThatFit = <T>(items: T[], around: object = {}): T[] => {
  let size = sizeOf(around) + 100;
  const over = items.findIndex((item, i) => (size += sizeOf(item) + 1) > ROOM && i > 0);
  return over < 0 ? items : items.slice(0, over);
};

export const inParts = <T>(name: string, items: T[], { start, total }: { start: number; total: number }) => {
  const fit = thoseThatFit(items);
  const next = start + fit.length;
  return { total, [name]: fit, ...(fit.length && next < total && { next_start: next }) };
};

/** The beginning of a text that is too long. */
export const cutToFit = (text: string) => {
  let short = text;
  while (sizeOf(short) > ROOM - 500) short = short.slice(0, Math.floor(short.length * 0.8));
  return short;
};
