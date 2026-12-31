// A program that somebody gave a key, as Command Center passes its calls on.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { call, sign } from "./api.mjs";

/** The session Command Center gives to one call of an app. There is no person in it. */
export const app = (values = {}) =>
  sign({ app: { id: randomUUID(), name: "Test app", may: "read", sites: null, ...values } }, "1m");

export const get = (path, query, as = app()) => call("GET", `apps/v1${path && `/${path}`}`, { as, query });
export const read = async (path, query, as) => {
  const { status, json, text } = await get(path, query, as);
  assert.equal(status, 200, text);
  return json;
};
/** Every page of a list. */
export const all = async (path, query, as) => {
  const pages = [];
  for (let cursor; ; ) {
    const { items, next } = await read(path, { ...query, ...(cursor && { cursor }) }, as);
    pages.push(items);
    if (!next) return pages;
    assert.notEqual(next, cursor);
    cursor = next;
  }
};
