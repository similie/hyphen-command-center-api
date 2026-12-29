import fetch, { type RequestInit } from "node-fetch";
import type { Connection } from "../../models";
import type { FlowRequest, Service, ServiceAction } from "../../models/types";
import { MqttClientManager } from "../../mqtt";
import { isObject } from "../objects";
import { agentFor, Inside } from "./address";
import { Stop } from "./problem";
import { actionOf, fixedPart, serviceOf, valuesOf, workOf } from "./services";
import { checkTopic } from "./topics";
import { fill, fillAll, type Look, read } from "./values";

/** Sends through a connection, or asks. */

const SECONDS = 15;
const LONGEST_ANSWER = 1024 * 1024;
/** The broker breaks the whole connection when a message is bigger. */
const LONGEST_MESSAGE = 128 * 1024;

export type Content = {
  /** What the step says, with the values of the message in it. */
  step: Record<string, unknown>;
  message: unknown;
  /** Not for the service. With it, the same message can go through the step once more. */
  found?: Record<string, unknown>;
  device: unknown;
  received: unknown;
};

/** What came back, as the other side wrote it. Without what signs in, should that be in it. */
export type Said = { status?: number; text?: string };

/** It didn't arrive. `again` says whether another try can make a difference. */
export class NotSent extends Error {
  public constructor(
    reason: string,
    public readonly again: boolean,
    /** The other side says how many seconds to wait. */
    public readonly after?: number,
    public readonly said: Said = {},
  ) {
    super(reason);
  }
}

// ---------- a web address
/** They say where a request goes or how long it is, which isn't up to a step. */
const OURS = ["host", "content-length", "connection", "transfer-encoding", "upgrade", "expect"];

const signInHeaders = ({ signIn }: Connection, secrets: Record<string, string>) => {
  if (signIn === "bearer") return { Authorization: `Bearer ${secrets.token}` };
  if (signIn === "basic") {
    const both = Buffer.from(`${secrets.user}:${secrets.password}`).toString("base64");
    return { Authorization: `Basic ${both}` };
  }
  return signIn === "headers" ? secrets : {};
};

const urlOf = (service: Service, { fields = [], request }: ServiceAction, look: Look) => {
  const asTyped = new Set([
    ...fields.filter(({ kind }) => kind === "path").map(({ key }) => `step.${key}`),
    ...(service.fields ?? []).filter(({ kind }) => kind === "address").map(({ key }) => `connection.${key}`),
  ]);
  const optional = new Set(fields.filter((field) => field.optional).map(({ key }) => `step.${key}`));
  const orNothing: Look = (path) => look(path) ?? (optional.has(path.join(".")) ? "" : undefined);
  const write = (value: string, reference: string) =>
    asTyped.has(reference) ? value : encodeURIComponent(value);
  const text = request!.url.replace(/\{\{\s*step\.([\w-]+)\s*\}\}/g, (all, key) =>
    optional.has(`step.${key}`) && !orNothing(["step", key]) ? "" : all,
  );
  const url = new URL(fillAll(text, look, write));
  const start = new URL(fillAll(fixedPart(request!.url), look, write));
  // What signs in belongs to this host. No value in a message may lead elsewhere.
  if (url.origin !== start.origin || url.username || url.password) {
    throw new NotSent("The path leads to another address than the connection has", false);
  }
  return url;
};

const writeBody = (as: unknown, body: unknown): Pick<RequestInit, "body"> & { type: string } => {
  if (as === "form") {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(isObject(body) ? body : {})) {
      form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    return { body: form.toString(), type: "application/x-www-form-urlencoded" };
  }
  if (as === "text") {
    return { body: typeof body === "string" ? body : JSON.stringify(body ?? ""), type: "text/plain" };
  }
  return { body: JSON.stringify(body ?? null), type: "application/json" };
};

const readAnswer = async (answer: Awaited<ReturnType<typeof fetch>>, longest: number) => {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of answer.body ?? []) {
    parts.push(Buffer.from(part));
    if ((size += part.length) > longest) break;
  }
  return { text: Buffer.concat(parts).toString(), whole: size <= longest };
};

/** JSON where it is JSON. */
export const readText = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const TRY_AGAIN = [408, 425, 429];
const secondsIn = (value: string | null) => {
  const seconds = Number(value) || (Date.parse(value ?? "") - Date.now()) / 1000;
  return seconds > 0 ? Math.min(seconds, 24 * 60 * 60) : undefined;
};

const writeRequest = (
  connection: Connection,
  service: Service,
  action: ServiceAction,
  secrets: Record<string, string>,
  look: Look,
) => {
  const { request } = action;
  const filled = (value: unknown) => fill(value, look);
  const url = urlOf(service, action, look);
  for (const [key, value] of Object.entries((filled(request!.query) ?? {}) as object)) {
    if (value !== null && value !== "") url.searchParams.append(key, String(value));
  }
  const method = String(filled(request!.method));
  const hasBody = !["GET", "HEAD"].includes(method) && request!.body !== undefined;
  const { body, type } = hasBody ? writeBody(filled(request!.as), filled(request!.body)) : {};
  const more = filled(request!.moreHeaders);
  const theirs = { ...(filled(request!.headers) as object), ...(isObject(more) ? more : {}) };
  const headers: Record<string, string> = { "user-agent": "Hyphen", ...(type && { "content-type": type }) };
  // By name in small letters, so that none is there twice. What signs in comes last.
  for (const [key, value] of Object.entries(theirs)) {
    if (!OURS.includes(key.toLowerCase())) headers[key.toLowerCase()] = String(value ?? "");
  }
  for (const [key, value] of Object.entries(signInHeaders(connection, secrets))) {
    headers[key.toLowerCase()] = value;
  }
  return { url, method, headers, body };
};

const sendRequest = async (
  { url, ...request }: ReturnType<typeof writeRequest>,
  connection: Connection,
  signal: AbortSignal,
) => {
  const answer = await fetch(url, {
    ...request,
    signal,
    redirect: "manual",
    agent: agentFor(url, connection.inside),
  });
  if (answer.status >= 300 && answer.status < 400) {
    answer.body?.resume?.();
    const { status } = answer;
    throw new NotSent(`It answered that the address has moved (${status}). Put the new one on the connection.`, false, undefined, { status });
  }
  const { text, whole } = await readAnswer(answer, answer.ok ? LONGEST_ANSWER : 2000);
  const { status, statusText } = answer;
  if (!answer.ok) {
    const again = status >= 500 || TRY_AGAIN.includes(status);
    const reason = [`${status} ${statusText}`.trim(), text.trim().slice(0, 300)].filter(Boolean).join(": ");
    throw new NotSent(reason, again, secondsIn(answer.headers.get("retry-after")), { status, text });
  }
  if (!whole) throw new NotSent("The answer is too big", false, undefined, { status, text });
  return { answer: readText(text), status, text };
};

// ---------- the message broker
const writeMessage = ({ publish }: ServiceAction, look: Look) => {
  const topic = fillAll(publish!.topic, look, (value) => value);
  const reason = checkTopic(topic);
  if (reason) throw reason;
  const message = fill(publish!.message, look);
  const text = typeof message === "string" ? message : JSON.stringify(message ?? null);
  if (Buffer.byteLength(text) > LONGEST_MESSAGE) throw new NotSent("The message is too big for MQTT", false);
  return { topic, text };
};

const publish = async ({ topic, text }: ReturnType<typeof writeMessage>, signal: AbortSignal) => {
  const client = MqttClientManager.getClient();
  // It would leave later by itself, and once more with the next try.
  if (!client || client.connected === false) throw new NotSent("The message broker is away", true);
  await new Promise<void>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    client.publish(topic, text, { qos: 1 }, (error) => (error ? reject(error) : resolve()));
  });
};

// ---------- all of them
const HIDDEN = "•••";
const hide = (text: string, secrets: string[]) =>
  secrets.reduce((all, secret) => (secret.length > 3 ? all.replaceAll(secret, HIDDEN) : all), text);
const hidden = ({ status, text }: Said, secrets: string[]): Said => ({
  ...(status !== undefined && { status }),
  ...(text !== undefined && { text: hide(text, secrets) }),
});

const find = (connection: Connection, actionName: string, { step, message, device, received }: Content) => {
  const service = serviceOf(connection.service);
  const action = actionOf(service, actionName);
  if (!service || !action) {
    throw new NotSent(`This Hyphen doesn't know "${connection.service}" with "${actionName}"`, false);
  }
  const all = { step, message, device, received, connection: valuesOf(service, connection.values) };
  const look: Look = (path) => read(all, path);
  return { service, action, all, look };
};

/** What would be sent, for people to look at. It never reads what signs in. */
export const preview = (connection: Connection, actionName: string, content: Content): FlowRequest => {
  const { service, action, look } = find(connection, actionName, content);
  if (action.publish) {
    const { topic, text } = writeMessage(action, look);
    return { kind: "publish", topic, message: text };
  }
  if (!action.request) return { kind: "package", values: content.step };
  const secrets = Object.fromEntries(Object.keys(connection.secrets).map((name) => [name, HIDDEN]));
  const { url, method, headers, body } = writeRequest(connection, service, action, secrets, look);
  if (connection.signIn === "basic") headers.authorization = `Basic ${HIDDEN}`;
  return { kind: "request", method, url: url.href, headers, ...(body !== undefined && { body: String(body) }) };
};

/** Gives the answer, and how it was written, or throws `NotSent`. */
export const sendThrough = async (
  connection: Connection,
  actionName: string,
  content: Content,
): Promise<{ answer?: unknown; said: Said }> => {
  const { service, action, all, look } = find(connection, actionName, content);
  const seconds = action.limits?.seconds ?? SECONDS;
  const signal = AbortSignal.timeout(seconds * 1000);
  let secrets: Record<string, string> = {};
  try {
    secrets = connection.readSecrets();
    if (action.request) {
      const request = writeRequest(connection, service, action, secrets, look);
      const { answer, ...said } = await sendRequest(request, connection, signal);
      return { answer, said: hidden(said, Object.values(secrets)) };
    }
    if (action.publish) {
      await publish(writeMessage(action, look), signal);
      return { said: {} };
    }
    const answer = await workOf(service)[action.name]({ ...all, secrets, signal });
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    return { answer, said: hidden({ text }, Object.values(secrets)) };
  } catch (error) {
    const { message, again, after, said = {} } = error as NotSent;
    const reason = signal.aborted
      ? `No answer within ${seconds} seconds`
      : message.replace(/^request to .* failed, reason: /, "");
    // Another try can't change what the flow or the connection says.
    const final = again === false || [Stop, Inside, TypeError].some((kind) => error instanceof kind) || Inside.isIn(message);
    throw new NotSent(hide(reason, Object.values(secrets)), !final, after, hidden(said, Object.values(secrets)));
  }
};
