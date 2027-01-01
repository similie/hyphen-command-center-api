import {
  ControllerFunctionNames as Fn,
  HttpError,
  RC,
  RequestQueryParams,
  type ExpressNext,
  type ExpressRequest,
  type ExpressResponse,
} from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import {
  AgentController,
  AgentsController,
  AppController,
  AppsController,
  CommandDescriptionController,
  ConnectionController,
  DecoderController,
  DeviceBuildSettingController,
  DeviceConfigController,
  DeviceController,
  DeviceProblemController,
  DeviceProfileController,
  DeviceRegistrationController,
  DeviceStreamController,
  DeviceVisitController,
  FlowController,
  FlowDeliveryController,
  FlowRunController,
  FlowVersionController,
  ForwarderController,
  ForwardMapController,
  ForwardTemplateController,
  HeartbeatController,
  HighlightController,
  IdentityCertificatesController,
  ParameterValueController,
  PublicPageController,
  RepositoryController,
  FirmwareController,
  SensorController,
  SiteController,
} from "../controllers";
import {
  Connection,
  Device,
  DeviceConfig,
  DeviceProfile,
  Forwarder,
  ParameterValue,
  SourceRepository,
} from "../models";
import { ParameterValueOwnerBy } from "../models/types";
import { agentIn } from "../services/agents/who";
import { appIn } from "../services/apps/who";
import { withoutFirmwareKey, type FirmwareKey } from "../services/firmware-key";
import { pageIn } from "../services/public-pages";
import { checkRequest } from "./requests";
import { Role } from "./role";

/**
 * The lowest role that may use a route. `or` lets a lower role in when the
 * request passes a check. FIRMWARE_KEY is for a device, never for a person.
 * AGENT is for an assistant that a manager connected, and it opens nothing else.
 * APP is the same for a program that an admin gave a key. It has no person.
 * PAGE is a visitor of one public page, who sees nothing else.
 */
type Check = (req: ExpressRequest) => Promise<boolean>;
type Rule = Role | "FIRMWARE_KEY" | "AGENT" | "APP" | "PAGE" | { from: Role; or: [Role, Check] };

const { VISITOR, MANAGER, USER_MANAGER, ADMIN } = Role;

const give = (rule: Rule, ...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, rule]));

/** The generated routes that read. */
const reads = (rule: Rule) =>
  give(rule, Fn.FIND, Fn.FIND_ONE, Fn.SCHEMA, Fn.COUNT, Fn.SUM, Fn.AVG);
/** These write straight to the response, so they skip `withoutSecrets`. */
const streams = () => give(ADMIN, Fn.STREAM, Fn.STREAM_BATCH);
/** The generated routes that change something. */
const changes = (rule: Rule) => ({
  ...changesWhole(rule),
  ...give(rule, Fn.POPULATE, Fn.DEPOPULATE),
});
/** Without the two that change one item in a list, which nothing checks. */
const changesWhole = (rule: Rule) =>
  give(
    rule,
    Fn.CREATE,
    Fn.UPDATE,
    Fn.UPDATE_ONE,
    Fn.DESTROY,
    Fn.DESTROY_ONE,
    Fn.SEEK,
  );

const isId = (value: unknown): value is UUID =>
  typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const forwarderById = (id: unknown) =>
  isId(id) ? Forwarder.findOne({ where: { id } }) : null;
const isForDevice = (forwarder: Forwarder | null) =>
  forwarder?.ownedBy === ParameterValueOwnerBy.DEVICE;
const each = async <T>(body: T | T[], check: (item: T) => Promise<boolean>) => {
  const items = [body].flat() as T[];
  for (const item of items) if (!(await check(item))) return false;
  return items.length > 0;
};

/** Managers look after the forwarders of a device, not the system's own. */
const addsDeviceForwarder: Check = ({ body }) =>
  each<Partial<Forwarder>>(body, async ({ owner, ownedBy }) => {
    if (ownedBy !== ParameterValueOwnerBy.DEVICE || !isId(owner)) return false;
    return !!(await Device.findOne({ where: { id: owner } }));
  });
const keepsDeviceForwarder: Check = async ({ params, body }) => {
  const current = await forwarderById(params.id);
  return (
    isForDevice(current) &&
    [undefined, current.owner].includes(body?.owner) &&
    [undefined, current.ownedBy].includes(body?.ownedBy)
  );
};
/** The form saves these before the new forwarder, so it may not exist yet. */
const ownedByDeviceForwarder = async (value: Partial<ParameterValue>) => {
  if (value.ownedBy !== ParameterValueOwnerBy.INTEGRATION || !isId(value.owner)) return false;
  const forwarder = await forwarderById(value.owner);
  return !forwarder || isForDevice(forwarder);
};
const addsForwarderValue: Check = ({ body }) =>
  each<Partial<ParameterValue>>(body, ownedByDeviceForwarder);
const removesForwarderValue: Check = async ({ params }) => {
  const value = isId(params.id) && (await ParameterValue.findOne({ where: { id: params.id } }));
  return !!value && ownedByDeviceForwarder(value);
};

/**
 * The map on the home page loads every device in batches, and asks for nothing
 * else. The size matters: the library doesn't survive one that isn't a number.
 */
const readsForMap: Check = async ({ query, params }) =>
  !Object.keys(query).length && /^[1-9]\d{0,2}$/.test(params.limiter);

/**
 * Who may use each route, by controller and method name. A route that isn't
 * here is refused for everyone, so a new one needs a line before it works.
 */
const buildRules = () => {
  const rules = new Map<Function, Record<string, Rule>>();
  const allow = <C extends { prototype: any }>(
    controller: C,
    table: { [name in keyof C["prototype"]]?: Rule },
  ) => rules.set(controller as unknown as Function, table as Record<string, Rule>);

  allow(DeviceController, {
    ...reads(VISITOR),
    ...streams(),
    streamBatch: { from: ADMIN, or: [VISITOR, readsForMap] },
    ...changes(MANAGER),
    getDeviceStatistics: VISITOR,
    getDeviceDetails: VISITOR,
    getDeviceSensors: VISITOR,
    latest: VISITOR,
    readings: VISITOR,
    history: VISITOR,
    heard: VISITOR,
    measured: VISITOR,
    setSensor: MANAGER,
    rebuildCertificate: MANAGER,
    updateTimezoneOnDevice: MANAGER,
    addSensorToDevice: MANAGER,
    syncSensorWithDevice: MANAGER,
    removeSensorFromDevice: MANAGER,
    createOtaUpdate: MANAGER,
    settingsToTry: MANAGER,
    changeSettings: MANAGER,
    getDevicesForOtaUpdate: "FIRMWARE_KEY",
    getArtifact: MANAGER,
    localFlash: MANAGER,
  });
  // The files for a board hold its private key, as those of a build do.
  allow(FirmwareController, { ...give(MANAGER, "list", "forBoard"), ...give(USER_MANAGER, "look", "load", "remove") });
  // They hold the WiFi of a site.
  allow(DeviceBuildSettingController, give(MANAGER, "own", "keep", "counts"));
  allow(HeartbeatController, give(VISITOR, Fn.FIND, Fn.SCHEMA));
  allow(DeviceRegistrationController, give(VISITOR, Fn.FIND, Fn.SCHEMA));
  allow(DeviceStreamController, give(VISITOR, Fn.FIND, Fn.SCHEMA, Fn.COUNT));
  allow(DeviceConfigController, {
    ...give(MANAGER, Fn.FIND, Fn.SCHEMA, Fn.CREATE, Fn.UPDATE),
    publishConfig: MANAGER,
  });
  allow(SensorController, {
    ...reads(VISITOR),
    ...streams(),
    ...changes(USER_MANAGER),
    usage: VISITOR,
  });
  allow(CommandDescriptionController, { ...reads(MANAGER), ...changesWhole(USER_MANAGER) });
  allow(HighlightController, { ...reads(VISITOR), ...changesWhole(USER_MANAGER) });
  allow(SiteController, { ...reads(VISITOR), ...changesWhole(MANAGER) });
  allow(DeviceProblemController, {
    recent: VISITOR,
    ...give(MANAGER, "take", "release", "close"),
  });
  // Visitors can be guests, and a note may be meant for the team only.
  allow(DeviceVisitController, give(MANAGER, "keys", "recent", "record"));
  allow(DeviceProfileController, { ...reads(VISITOR), ...changes(USER_MANAGER) });
  allow(ForwarderController, {
    ...reads(MANAGER),
    ...streams(),
    ...changes(USER_MANAGER),
    create: { from: USER_MANAGER, or: [MANAGER, addsDeviceForwarder] },
    updateOne: { from: USER_MANAGER, or: [MANAGER, keepsDeviceForwarder] },
    destroyOne: { from: USER_MANAGER, or: [MANAGER, keepsDeviceForwarder] },
  });
  allow(ParameterValueController, {
    ...give(MANAGER, Fn.FIND, Fn.SCHEMA),
    create: { from: USER_MANAGER, or: [MANAGER, addsForwarderValue] },
    destroyOne: { from: USER_MANAGER, or: [MANAGER, removesForwarderValue] },
    destroy: USER_MANAGER,
    update: ADMIN,
  });
  allow(ForwardTemplateController, {
    ...reads(MANAGER),
    ...streams(),
    ...changes(USER_MANAGER),
  });
  allow(ForwardMapController, {
    ...reads(MANAGER),
    ...streams(),
    ...changes(USER_MANAGER),
  });
  // The code in a flow runs in a closed box, so it needs no admin.
  allow(FlowController, {
    ...reads(MANAGER),
    ...changesWhole(USER_MANAGER),
    ...give(MANAGER, "allLive", "live", "answers", "log", "lost", "templates"),
    ...give(USER_MANAGER, "checkDraft", "publish", "messages", "tryOut", "again", "drop", "countPast", "past", "stopPast"),
  });
  allow(FlowVersionController, reads(MANAGER));
  allow(FlowRunController, reads(MANAGER));
  allow(FlowDeliveryController, reads(MANAGER));
  allow(ConnectionController, {
    ...reads(MANAGER),
    ...changesWhole(USER_MANAGER),
    services: MANAGER,
    inside: ADMIN,
  });
  // A decoder is code that runs on this server, and a repository decides what
  // goes into the firmware, so only an admin may change them.
  allow(DecoderController, {
    ...reads(USER_MANAGER),
    ...streams(),
    ...changes(ADMIN),
    runDecoder: ADMIN,
    checkDecoder: USER_MANAGER,
  });
  allow(RepositoryController, { ...reads(USER_MANAGER), ...changes(ADMIN) });
  allow(IdentityCertificatesController, { downloadCertificate: ADMIN });
  allow(AgentController, { answer: "AGENT" });
  // Everyone who can connect an agent can stop them all.
  allow(AgentsController, { ...give(MANAGER, "rules", "stop", "calls", "keepBack"), change: ADMIN });
  allow(AppController, give("APP", "about", "sites", "profiles", "highlights", "devices", "device", "readings", "latest", "problems", "listeners", "listen", "endListener", "give", "order", "takeBack"));
  allow(AppsController, { keepBack: ADMIN });
  // What is on a public page is for everybody, so an admin decides.
  allow(PublicPageController, { own: MANAGER, keep: ADMIN, link: ADMIN, ...give("PAGE", "shown", "history") });
  return rules;
};

/** Fields that stay on the server, below the role that may see them. */
const secrets = (): { controller: Function; model: Function; fields: string[]; from?: Role }[] => [
  { controller: RepositoryController, model: SourceRepository, fields: ["sshKey"] },
  { controller: ConnectionController, model: Connection, fields: ["secrets"] },
  {
    // The defaults hold the WiFi password and SIM PIN for building firmware.
    controller: DeviceProfileController,
    model: DeviceProfile,
    fields: ["defConfigSchema", "script"],
    from: MANAGER,
  },
];
const secretsFor = (role: Role) =>
  secrets().filter(({ from }) => from === undefined || role < from);

const roleOf = (res: ExpressResponse): Role | undefined => {
  const role = res.locals.user?.user?.role;
  return Number.isInteger(role) ? role : undefined;
};

/** Takes the secrets out of an answer, however deep the record is in it. */
const withoutSecrets = (role: Role, value: any): any => {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(role, item));
  if (value instanceof DeviceConfig) {
    if (value.meta?.secret) return { ...value, data: null };
    return typeof value.data === "string"
      ? { ...value, data: withoutFirmwareKey(value.data) }
      : value;
  }
  if (value instanceof ParameterValue) {
    const { value: _value, iv: _iv, ...rest } = value;
    return value.secret ? rest : value;
  }
  if (value instanceof Connection) {
    // Only which ones are there.
    return { ...value, secrets: Object.keys(value.secrets ?? {}) };
  }
  const secret = secretsFor(role).find(({ model }) => value instanceof model);
  if (secret) {
    return Object.fromEntries(
      Object.entries(value).filter(([key]) => !secret.fields.includes(key)),
    );
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withoutSecrets(role, item)]),
  );
};

/** Searching or sorting by a hidden field gives it away one guess at a time. */
const asksAbout = (fields: string[], value: any): boolean => {
  if (Array.isArray(value)) return value.some((item) => asksAbout(fields, item));
  if (!value || typeof value !== "object") return fields.includes(value);
  return Object.entries(value).some(
    ([key, item]) => fields.includes(key) || asksAbout(fields, item),
  );
};
const asksAboutSecret = (controller: Function, role: Role, req: ExpressRequest) => {
  const hidden = secretsFor(role).filter((secret) => secret.controller === controller);
  if (!hidden.length) return false;
  const { where, sort } = new RequestQueryParams(req.query as any);
  const asked = [where, sort, req.params, req.body?.query, req.body?.criteria];
  if (req.method === "DELETE") asked.push(req.body);
  return hidden.some(({ fields }) => asksAbout(fields, asked));
};

const mayUse = async (rule: Rule | undefined, req: ExpressRequest, res: ExpressResponse) => {
  if (rule === undefined) return false;
  if (rule === "FIRMWARE_KEY") {
    const key = res.locals.user?.firmware as FirmwareKey | undefined;
    return (
      !!key && key.device === req.params.deviceId && key.build === req.params.buildId
    );
  }
  if (rule === "APP") return !!appIn(res.locals.user);
  if (rule === "PAGE") return !!pageIn(res.locals.user);
  const role = roleOf(res);
  if (role === undefined) return false;
  if (rule === "AGENT") return role >= MANAGER && !!agentIn(res.locals.user);
  if (res.locals.user.agent !== undefined) return false;
  if (typeof rule === "number") return role >= rule;
  const [lower, check] = rule.or;
  return role >= rule.from || (role >= lower && (await check(req)));
};

/** Puts the rules in front of every route. Call it before the server is made. */
export const applyAccessRules = () => {
  const { actions, uses, useInterceptors } = RC.getMetadataArgsStorage();
  const rules = buildRules();
  const done = new Map<Function, Set<string>>();
  for (const { target, method } of actions) {
    const seen = done.get(target) ?? done.set(target, new Set()).get(target)!;
    if (seen.has(method)) continue;
    seen.add(method);
    const table = rules.get(target);
    const rule = table && Object.hasOwn(table, method) ? table[method] : undefined;
    // First in the list, so nothing else on the route runs before it.
    uses.unshift({
      target,
      method,
      afterAction: false,
      middleware: async (req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => {
        try {
          if ((await mayUse(rule, req, res)) && !asksAboutSecret(target, roleOf(res), req)) {
            await checkRequest(target, method, req);
            return next();
          }
        } catch (error) {
          if (error instanceof HttpError) {
            const { httpCode, name, message } = error;
            return res.status(httpCode).json({ name, message });
          }
          console.error("Could not check access:", (error as Error).message);
        }
        console.warn("🚫 Refused:", req.method, req.path);
        res.status(403).json({ name: "ForbiddenError", message: "You may not do this" });
      },
    });
    useInterceptors.push({
      target,
      method,
      interceptor: ({ response }: { response: ExpressResponse }, content: unknown) =>
        withoutSecrets(roleOf(response) ?? Role.BLOCKED, content),
    });
  }
};
