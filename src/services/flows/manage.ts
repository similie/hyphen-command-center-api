import { In, NotFoundError } from "@similie/ellipsies";
import { Connection, Device, DeviceProfile, Flow, FlowVersion, Highlight, Sensor, Site } from "../../models";
import type { FlowCheck, FlowDocument, FlowStart, Service, SignInKind } from "../../models/types";
import { conflict, isId, isObject, onlyKnown, optionalText, refuse, text } from "../check";
import { answersOn, fixedPart, serviceOf, signInFields, signInsOf, valuesOf } from "./services";
import { checkDocument, emptyFlow, type Known, mentioned, readDocument, sendsIn } from "./document";
import { fillAll, read } from "./values";

/** What people do with flows and connections. */

// ---------- flows
const exists = async ({ from: { kind, id } }: FlowStart) => {
  if (kind === "everything") return true;
  if (kind === "connection") {
    const connection = isId(id) ? await Connection.findOneBy({ id: id as any }) : null;
    return !!serviceOf(connection?.service)?.actions.some(answersOn);
  }
  const model = { site: Site, profile: DeviceProfile, device: Device, sensor: Sensor }[kind];
  return isId(id) && (model as unknown as typeof Site).existsBy({ id: id as any });
};
/**
 * A flow that starts from what a system answers could send something there
 * again, by itself or through other flows, and it would go on for ever.
 */
const roundFor = async (document: FlowDocument, flow?: string): Promise<string[]> => {
  const { kind, id: start } = document.start.from;
  if (kind !== "connection" || !start) return [];
  const goesTo = (one: FlowDocument) => sendsIn(one).map(({ settings }) => settings.connection as string);
  const others: { document: FlowDocument }[] = await Flow.getRepository().query(
    `SELECT "v"."document" FROM "flow" "f" JOIN "flow_version" "v" ON "v"."id" = "f"."version"
      WHERE "v"."document"->'start'->'from'->>'kind' = 'connection' AND "f"."id" IS DISTINCT FROM $1::uuid`,
    [flow ?? null],
  );
  const comesBack = (first: string) => {
    const seen = new Set([first]);
    for (const at of seen) {
      if (at === start) return true;
      for (const other of others) {
        if (other.document.start.from.id === at) for (const next of goesTo(other.document)) seen.add(next);
      }
    }
    return false;
  };
  return [...new Set(goesTo(document))].filter(comesBack);
};
/** `flow` is the one that is drawn. What runs of it now doesn't count any more. */
const knownTo = async (document: FlowDocument, flow?: string): Promise<Known> => {
  const { connections, highlights } = mentioned(document);
  const [start, round, places, meanings] = await Promise.all([
    exists(document.start),
    roundFor(document, flow),
    Connection.findBy({ id: In(connections.filter(isId)) as any }),
    Highlight.findBy({ id: In(highlights.filter(isId)) as any }),
  ]);
  return {
    start,
    round,
    connections: places.map(({ id, service }) => ({ id: id as string, service })),
    highlights: meanings.map(({ id }) => id as string),
  };
};
export const documentFrom = (value: unknown) => {
  try {
    return readDocument(value);
  } catch (error) {
    return refuse((error as Error).message);
  }
};
/** What isn't right yet, for each step. It may be unfinished. */
export const checkFlowDocument = async (value: unknown, flow?: unknown): Promise<FlowCheck> => {
  const document = documentFrom(value);
  return checkDocument(document, await knownTo(document, isId(flow) ? flow : undefined));
};

export const checkFlow = async (values: Partial<Flow>, ids?: string[]): Promise<Partial<Flow>> => {
  if (!isObject(values)) return refuse("The flow is missing");
  onlyKnown(values, ["id", "name", "notes", "enabled", "draft", "createdAt", "updatedAt"], "A flow that is changed");
  const { name, notes, enabled, draft } = values;
  if (enabled !== undefined && typeof enabled !== "boolean") refuse("A flow is on or off");
  return {
    ...((!ids || name !== undefined) && { name: text(name, "The name") }),
    ...(notes !== undefined && { notes: optionalText(notes, "The notes", 5000) ?? null }),
    ...(enabled !== undefined && { enabled }),
    ...((!ids || draft !== undefined) && { draft: draft === undefined ? emptyFlow() : documentFrom(draft) }),
  };
};

/**
 * From now on messages go through the draft, or through an earlier version
 * when somebody goes back to that one. The draft stays as it is.
 */
export const publishFlow = async (id: string, earlier: unknown, by: string): Promise<Flow> => {
  const flow = await Flow.findOneBy({ id: id as any });
  if (!flow) throw new NotFoundError("There is no such flow");
  const old = isId(earlier) ? await FlowVersion.findOneBy({ id: earlier as any, flow: id }) : null;
  if (earlier !== undefined && !old) refuse("There is no such version");
  const document = old?.document ?? flow.draft;
  const { problems } = await checkDocument(document, await knownTo(document, id));
  if (problems.length) {
    const [{ step, text: reason }] = problems;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    refuse(`This can't run yet. ${step ? `Step "${step}": ` : ""}${reason}${more}`);
  }
  if (old) return Object.assign(flow, { version: old.id as string }).save();
  return Flow.getRepository().manager.transaction(async (manager) => {
    // One at a time, or two would get the same number.
    await manager.query(`SELECT 1 FROM "flow" WHERE "id" = $1 FOR UPDATE`, [id]);
    const last = (await manager.maximum(FlowVersion, "number", { flow: id })) ?? 0;
    const version = await manager.save(
      FlowVersion.create({ flow: id, number: last + 1, document, publishedBy: by }),
    );
    return manager.save(Object.assign(flow, { version: version.id as string }));
  });
};

/** The flows that use something, in what runs or in what somebody is drawing. */
const flowsWith = async (where: string, ids: string[]): Promise<{ name: string }[]> =>
  Flow.createQueryBuilder("f")
    .leftJoin("flow_version", "v", `"v"."id" = "f"."version"`)
    .where(ids.map((_, i) => where.replaceAll("?", `:id${i}`)).join(" OR ") || "FALSE")
    .setParameters(Object.fromEntries(ids.map((id, i) => [`id${i}`, id])))
    .getMany();
export const checkNoFlowsFrom = async (kind: "site" | "profile" | "sensor", ids: string[]) => {
  const start = (document: string) => `${document}->'start'->'from'->>'id' = ?`;
  const [first] = await flowsWith(`${start(`"f"."draft"`)} OR ${start(`"v"."document"`)}`, ids);
  if (first) conflict(`The flow "${first.name}" starts from this ${kind}. Change it first.`);
};
export const checkConnectionUnused = async (ids: string[]) => {
  const uses = (document: string) =>
    `(EXISTS (SELECT 1 FROM json_array_elements(${document}->'steps') "s" WHERE "s"->'settings'->>'connection' = ?)
      OR ${document}->'start'->'from'->>'id' = ?)`;
  const [first] = await flowsWith(`${uses(`"f"."draft"`)} OR ${uses(`"v"."document"`)}`, ids);
  if (first) conflict(`The flow "${first.name}" uses this connection. Change it first.`);
};

// ---------- connections
const addressOf = (value: unknown, what: string) => {
  const url = URL.parse(text(value, what, 500));
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    return refuse(`${what} starts with https:// and has no user, no question mark and no #`);
  }
  return url.href.replace(/\/+$/, "");
};

const checkValues = ({ fields = [] }: Service, given: unknown) => {
  if (!isObject(given)) return refuse("The settings of the connection are missing");
  onlyKnown(given, fields.map(({ key }) => key), "This service");
  return Object.fromEntries(
    fields.flatMap(({ key, title, kind, optional, choices, default: usual }) => {
      const what = title ?? key;
      const value = given[key] ?? usual;
      if (value === undefined || value === null || value === "") {
        return optional ? [] : refuse(`${what} is missing`);
      }
      if (kind === "address") return [[key, addressOf(value, what)]];
      const fine =
        kind === "number"
          ? Number.isFinite(value)
          : kind === "yes-no"
            ? typeof value === "boolean"
            : kind === "choice"
              ? choices!.includes(value as string)
              : kind === "json" || (kind === "pairs" ? isObject(value) : typeof value === "string" && value.length <= 5000);
      return fine ? [[key, value]] : refuse(`${what} isn't right`);
    }),
  );
};

const HEADER = /^[!#$%&'*+.^`|~\w-]+$/;
/** New ones are written over the old ones, and what isn't given stays. */
const checkSecrets = (
  fields: ReturnType<typeof signInFields>,
  given: unknown,
  old: Connection["secrets"],
): Connection["secrets"] => {
  if (!isObject(given)) return refuse("What signs in is missing");
  if (fields) onlyKnown(given, fields.map(({ key }) => key), "This way to sign in");
  if ((process.env.ENV_SECRET_KEY?.length ?? 32) !== 32) {
    refuse("ENV_SECRET_KEY of this Hyphen needs exactly 32 characters before secrets can be saved");
  }
  const next = { ...old };
  for (const [key, value] of Object.entries(given)) {
    if (value === null) delete next[key];
    else {
      const plain = text(value, key, 5000);
      if (!HEADER.test(key)) refuse(`"${key}" can't be the name of a header`);
      if (/[^\x20-\x7e\x80-\xff]/.test(plain)) refuse(`${key} holds a character that can't be sent`);
      next[key] = Connection.encrypt(plain);
    }
  }
  const missing = fields?.find(({ key, optional }) => !optional && !next[key]);
  if (missing) refuse(`${missing.title ?? missing.key} is missing`);
  if (!fields && !Object.keys(next).length) refuse("Add a header");
  return next;
};

/** The hosts that get what signs in. A package can use any of the settings for that. */
const goesTo = (service: Service, given: Record<string, unknown>) => {
  const values = valuesOf(service, given);
  return JSON.stringify(
    service.actions.map(({ request, publish }) => {
      if (publish) return "";
      if (!request) return values;
      return new URL(fillAll(fixedPart(request.url), (path) => read({ connection: values }, path), (value) => value)).origin;
    }),
  );
};

export const checkConnection = async (values: Partial<Connection>, ids?: string[]): Promise<Partial<Connection>> => {
  if (!isObject(values)) return refuse("The connection is missing");
  if ("inside" in values) refuse("Only an admin allows an address inside the network, with its own request");
  onlyKnown(values, ["id", "name", "service", "values", "signIn", "secrets", "createdAt", "updatedAt"], "A connection");
  if (ids && ids.length !== 1) refuse("Change connections one at a time");
  const old = ids ? await Connection.findOneBy({ id: ids[0] as any }) : null;
  if (ids && !old) throw new NotFoundError("There is no such connection");
  const tidy: Partial<Connection> = {};
  if (!old || values.name !== undefined) {
    tidy.name = text(values.name, "The name");
    const same = await Connection.createQueryBuilder("c").where("lower(c.name) = lower(:name)", { name: tidy.name }).getMany();
    if (same.some(({ id }) => id !== old?.id)) conflict(`There is a connection called ${tidy.name} already`);
  }
  if (old && values.service !== undefined && values.service !== old.service) refuse("Make a new connection for another service");
  const service = serviceOf(old?.service ?? values.service) ?? refuse("There is no such service");
  if (!old) tidy.service = service.name;
  if (!old || values.values !== undefined) tidy.values = checkValues(service, values.values ?? {});

  const signIns = signInsOf(service);
  const kind = (values.signIn ?? old?.signIn ?? signIns[0].kind) as SignInKind;
  const signIn = signIns.find((one) => one.kind === kind) ?? refuse("This service signs in another way");
  if (!old || values.signIn !== undefined || values.secrets !== undefined || tidy.values) {
    // Somebody who may change a connection may not read what signs in there.
    // They could, if it went to another address together with the old secrets.
    const moved = !!old && (kind !== old.signIn || (!!tidy.values && goesTo(service, tidy.values) !== goesTo(service, old.values)));
    if (moved && kind === old.signIn && Object.keys(old.secrets).length && !Object.keys((values.secrets as object) ?? {}).length) {
      refuse("The address is another one, so enter what signs in there again");
    }
    tidy.signIn = kind;
    tidy.secrets = checkSecrets(signInFields(signIn), values.secrets ?? {}, !old || moved ? {} : old.secrets);
  }
  return tidy;
};

/** Only for an admin: the machines beside this server that a connection may reach. */
export const allowInside = async (id: string, addresses: unknown): Promise<Connection> => {
  const connection = await Connection.findOneBy({ id: id as any });
  if (!connection) throw new NotFoundError("There is no such connection");
  if (!Array.isArray(addresses) || addresses.length > 20) return refuse("The addresses must be a list");
  connection.inside = addresses.map((one) => {
    const address = text(one, "The address", 260).toLowerCase();
    const url = URL.parse(`http://${address}`);
    // As it is written in the end, so 127.1 and 127.0.0.1 are the same.
    if (!url || url.pathname !== "/" || url.search || url.hash || url.username) refuse(`"${address}" isn't an address like 192.168.1.20:1880`);
    const port = /:(\d+)$/.exec(address)?.[1];
    return `${url!.hostname}${port ? `:${port}` : ""}`;
  });
  return connection.save();
};
