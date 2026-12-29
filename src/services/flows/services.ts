import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIELD_KINDS,
  SIGN_INS,
  type Service,
  type ServiceAction,
  type ServiceField,
  type SignIn,
} from "../../models/types";
import { isObject } from "../objects";
import { parsePath, references } from "./values";

/**
 * The services that flows can use. Each is a JSON file, so a service with a
 * web API needs no code. A package from `HYPHEN_MODULES` can add one that does.
 */

/** What a package gets when it has to do an action. */
export type Order = {
  connection: Record<string, unknown>;
  secrets: Record<string, string>;
  step: Record<string, unknown>;
  message: unknown;
  device: unknown;
  received: unknown;
  /** Stop when this does. */
  signal: AbortSignal;
};
/** What it gives back is the answer. An error that says `again: false` isn't tried again. */
export type Work = Record<string, (order: Order) => Promise<unknown>>;

const known = new Map<string, { service: Service; work: Work }>();

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEY = /^[A-Za-z][\w-]*$/;
const wrong = (what: string): never => {
  throw new Error(what);
};
const only = (value: unknown, keys: string[], what: string) => {
  if (!isObject(value)) return wrong(`${what} is missing`);
  const other = Object.keys(value).find((key) => !keys.includes(key));
  if (other) wrong(`${what} has no "${other}"`);
  return value;
};
const words = (value: unknown, what: string) =>
  typeof value === "string" && value.trim() ? value : wrong(`${what} is missing`);

const checkFields = (fields: ServiceField[] | undefined, what: string, usual: ServiceField["kind"]) => {
  if (fields !== undefined && !Array.isArray(fields)) wrong(`The fields of ${what} are a list`);
  for (const field of fields ?? []) {
    only(field, ["key", "title", "kind", "choices", "optional", "default", "hint"], `A field of ${what}`);
    if (!KEY.test(words(field.key, `The key of a field of ${what}`))) wrong(`"${field.key}" can't be a key`);
    const kind = field.kind ?? usual!;
    if (!FIELD_KINDS.includes(kind)) wrong(`There is no field of the kind "${kind}"`);
    if (kind === "choice" && !field.choices?.length) wrong(`"${field.key}" has no choices`);
    // A value in a step is part of the drawing, which people export and share.
    if (kind === "secret" && usual !== "secret") wrong(`"${field.key}" is a secret, so it belongs to signing in`);
  }
  const keys = (fields ?? []).map(({ key }) => key);
  if (new Set(keys).size !== keys.length) wrong(`${what} has the same field twice`);
};

export const signInsOf = ({ signIn }: Service): SignIn[] =>
  signIn === undefined ? [{ kind: "none" }] : [signIn].flat();

/** Undefined when people name the headers themselves. */
export const signInFields = ({ kind, fields }: SignIn): ServiceField[] | undefined =>
  kind === "headers"
    ? fields
    : {
        none: [],
        bearer: [{ key: "token", title: "Token" }],
        basic: [
          { key: "user", title: "User name", kind: "text" as const },
          { key: "password", title: "Password" },
        ],
      }[kind];

/** Where the fields of an address start and end, only the connection decides. */
export const fixedPart = (url: string) => url.replace(/\{\{(?!\s*connection\.).*$/s, "");

const checkAction = (service: Service, action: ServiceAction, work: Work) => {
  const what = `The action "${action?.name}"`;
  only(action, ["name", "title", "about", "uses", "fields", "request", "publish", "limits"], what);
  if (!NAME.test(words(action.name, "The name of an action"))) wrong(`"${action.name}" can't be a name`);
  words(action.title, `The title of ${action.name}`);
  if (action.uses && !(action.uses.length && action.uses.every((use) => ["send", "ask"].includes(use)))) {
    wrong(`${what} is for "send", "ask" or both`);
  }
  checkFields(action.fields, what, "text");
  const { request, publish, limits } = action;
  const ways = [request, publish, work[action.name]].filter(Boolean).length;
  if (ways !== 1) wrong(`${what} needs a "request", a "publish" or a package that does it`);
  if (request) {
    only(request, ["method", "url", "headers", "moreHeaders", "query", "body", "as"], what);
    words(request.method, `The method of ${action.name}`);
    const start = fixedPart(words(request.url, `The address of ${action.name}`));
    const address = service.fields?.find((field) => field.kind === "address");
    const fromConnection = address && new RegExp(`^\\{\\{\\s*connection\\.${address.key}\\s*\\}\\}`).test(start);
    // Otherwise a step could send what signs in to somebody else.
    if (!fromConnection && !/^https:\/\/[^/{}@]+\//.test(start)) {
      wrong(`The address of ${action.name} starts with https:// and a host, or with an address from the connection`);
    }
  }
  if (publish) only(publish, ["topic", "message"], what);
  const places = {
    step: (action.fields ?? []).map(({ key }) => key),
    connection: (service.fields ?? []).map(({ key }) => key),
  };
  for (const reference of references([request, publish])) {
    const [root, key] = parsePath(reference) ?? [];
    const fine =
      ["message", "device", "received"].includes(root) ||
      ((root === "step" || root === "connection") && places[root].includes(key));
    if (!fine) wrong(`${what} uses "${reference}", which isn't there`);
  }
  if (limits) {
    only(limits, ["tries", "perSecond", "seconds"], `The limits of ${action.name}`);
    if (!Object.values(limits).every((limit) => typeof limit === "number" && limit > 0)) {
      wrong(`The limits of ${action.name} are numbers above 0`);
    }
  }
};

/** Says what is wrong with a definition, for whoever writes one. */
export const checkService = (service: Service, work: Work = {}) => {
  only(service, ["format", "name", "title", "about", "fields", "signIn", "actions"], "The service");
  if (service.format !== 1) wrong('It needs "format": 1. A higher one is for a newer Hyphen.');
  if (!NAME.test(words(service.name, "The name"))) wrong(`"${service.name}" can't be a name`);
  words(service.title, "The title");
  checkFields(service.fields, "the connection", "text");
  for (const signIn of signInsOf(service)) {
    only(signIn, ["kind", "fields"], "Signing in");
    if (!SIGN_INS.includes(signIn.kind)) wrong(`This Hyphen can't sign in with "${signIn.kind}"`);
    checkFields(signIn.fields, "signing in", "secret");
    if (signIn.fields && signIn.kind !== "headers") wrong(`Signing in with "${signIn.kind}" has its own fields`);
  }
  if (!Array.isArray(service.actions) || !service.actions.length) wrong("It needs an action");
  for (const action of service.actions) checkAction(service, action, work);
  if (new Set(service.actions.map(({ name }) => name)).size !== service.actions.length) {
    wrong("Two actions have the same name");
  }
};

/** For a package: `context.addService(definition, { "insert-row": async (order) => … })`. */
export const addService = (service: Service, work: Work = {}) => {
  checkService(service, work);
  if (known.has(service.name)) wrong(`There is a service called "${service.name}" already`);
  known.set(service.name, { service, work });
};

const readFolder = (folder: string) => {
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
    try {
      addService(JSON.parse(readFileSync(join(folder, file), "utf8")));
    } catch (error) {
      console.error(`Left out the connection ${file}: ${(error as Error).message}`);
    }
  }
};
export const loadServices = () => {
  if (known.size) return;
  readFolder(fileURLToPath(new URL("../../connections", import.meta.url)));
  const { HYPHEN_CONNECTIONS } = process.env;
  if (!HYPHEN_CONNECTIONS) return;
  try {
    readFolder(HYPHEN_CONNECTIONS);
  } catch (error) {
    console.error(`Could not read HYPHEN_CONNECTIONS: ${(error as Error).message}`);
  }
};

export const allServices = () =>
  [...known.values()].map(({ service }) => service).sort((a, b) => a.title.localeCompare(b.title));
export const serviceOf = (name: unknown) => known.get(name as string)?.service;
export const workOf = (service: Service) => known.get(service.name)?.work ?? {};
export const actionOf = (service: Service | undefined, name: unknown) =>
  service?.actions.find((action) => action.name === name);
export const canUse = (action: ServiceAction, use: "send" | "ask") =>
  (action.uses ?? ["send"]).includes(use);
