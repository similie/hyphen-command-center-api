import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";

if (!process.env.HYPHEN_TEST_STACK) throw new Error("Run these with: node test/run.mjs");
export const stack = JSON.parse(process.env.HYPHEN_TEST_STACK);

export const ROLE = { BLOCKED: 0, GUEST: 1, VISITOR: 2, MANAGER: 3, USER_MANAGER: 4, ADMIN: 5 };

export const sign = (payload, expiresIn = "1h") => jwt.sign(payload, stack.secret, { expiresIn });

const people = {};
/** The same session Command Center gives a signed-in person. */
export const session = (role) =>
  (people[role] ??= (() => {
    const uid = randomUUID();
    return sign({ uid, user: { uid, name: `Role ${role}`, role } });
  })());

/** `as` is a role or a token; leave it out to call without signing in. */
export const call = async (method, path, { as, body, query, headers } = {}) => {
  const search = query
    ? "?" + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))
    : "";
  const res = await fetch(stack.api + path + search, {
    method,
    signal: AbortSignal.timeout(5000),
    headers: {
      ...(as !== undefined && { authentication: `Bearer ${typeof as === "number" ? session(as) : as}` }),
      ...(body !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json, buffer };
};

const control = async (path, body) => {
  const res = await fetch(stack.control + path, body && { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
};
export const routes = () => control("/routes");
export const sql = (text, values = []) => control("/sql", { text, values });
export const deviceMessage = (topic, message) => control("/device-message", { topic, message });
/** What the container of a build is given. */
export const buildOrder = (values) => control("/build-order", values);
/** As it comes in from the message broker. */
export const brokerMessage = (topic, message) => control("/broker-message", { topic, message });
/** The same for bytes, and it goes on to where the messages of devices are dealt with. */
export const deviceBytes = (topic, hex) => control("/device-bytes", { topic, hex });
/** As the API does when it starts. */
export const forgetFinished = () => control("/forget-finished", {});
/** One message through a flow that isn't saved. Nothing leaves. */
export const runFlow = (values) => control("/run-flow", values);
export const checkService = (service) => control("/check-service", service);
export const checkTemplate = (template) => control("/check-template", template);
/** So long it takes until a step remembers something. */
export const slowMemory = (ms) => control("/slow-memory", { ms });
/** What happens every minute and every hour. */
export const lookEverywhere = () => control("/look-everywhere", {});
export const countHours = () => control("/count-hours", {});
/** What happens once a day. */
export const lookForFirmware = () => control("/look-for-firmware", {});
/** What happens every quarter of an hour. */
export const dropOldBuilds = () => control("/drop-old-builds", {});
export const forgetOld = () => control("/forget-old", {});
/** Whether Hyphen reaches the broker. */
export const connected = (is) => control("/connected", { connected: is });
/** So many seconds an agent waits for the answer of a device. Without them, as usual. */
export const patience = (seconds) => control("/patience", { seconds });
/** Another key for what the server encrypts, or none. It gives the one before. */
export const secretKey = (key) => control("/secret-key", { key });
/** What the stand-ins were asked to do since the last call. */
export const takeCalls = async () => (await fetch(`${stack.control}/calls`, { method: "DELETE" })).json();

export const createDevice = async (values = {}) => {
  const res = await call("POST", "devices", { as: ROLE.ADMIN, body: { name: "Test device", ...values } });
  if (!res.json?.id) throw new Error(`No device: ${res.status} ${res.text}`);
  return res.json;
};

/** Makes a record through the API and fails loudly when it can't. */
export const make = async (path, body, as = ROLE.ADMIN) => {
  const res = await call("POST", path, { as, body });
  if (!res.json?.id) throw new Error(`Nothing made at ${path}: ${res.status} ${res.text}`);
  return res.json;
};
export const until = async (what, check) => {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Still waiting: ${what}`);
};
/** A reading that has arrived and is stored. */
export const reading = async (identity, content, topic = `Hy/Post/Reading/${identity}`) => {
  const count = async () => (await sql("select count(*)::int as n from device_streams where device = $1", [identity]))[0].n;
  const before = await count();
  await deviceMessage(topic, typeof content === "string" ? content : JSON.stringify({ device: identity, ...content }));
  await until("the message is stored", async () => (await count()) > before);
};
/** A device that was heard just now. Commands wait for one that is offline. */
export const onlineDevice = async (values) => {
  const device = await createDevice(values);
  await deviceMessage(`Hy/Post/Heartbeat/${device.identity}`, JSON.stringify({ device: device.identity }));
  await until("the device is online", async () => (await sql("select last_touched from device where id = $1", [device.id]))[0].last_touched);
  return device;
};
