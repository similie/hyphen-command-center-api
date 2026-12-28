import type {
  ExpressNext,
  ExpressRequest,
  ExpressResponse,
} from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";

/** Where the iPhone and Android apps run. */
const PHONE_APPS = ["capacitor://localhost", "https://localhost"];

/** Command Center keeps its Application URL here, from the settings page. */
const COMMAND_CENTER_URL = "command-center-url";

const originOf = (url: string) => {
  try {
    const { origin } = new URL(url.trim());
    // What browsers send for a page without a real address.
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

const isAllowed = async (origin: string, host = "") => {
  if (PHONE_APPS.includes(origin)) {
    return true;
  }
  // Command Center usually runs on the same machine, on another port.
  const caller = hostOf(origin);
  if (caller && caller === hostOf(`http://${host}`)) {
    return true;
  }
  const listed = (process.env.ALLOWED_ORIGINS ?? "").split(",");
  if (listed.some((url) => originOf(url) === origin)) {
    return true;
  }
  const url = await RedisCache.get<string>(COMMAND_CENTER_URL);
  return !!url && originOf(url) === origin;
};

const mentioned = new Set<string>();
const mention = (origin: string) => {
  if (mentioned.has(origin) || mentioned.size > 100) {
    return;
  }
  mentioned.add(origin);
  console.warn(
    `🚫 ${JSON.stringify(origin.slice(0, 200))} is not allowed to use this API. If it is your Command Center, correct the Application URL in its settings or add it to ALLOWED_ORIGINS.`,
  );
};

/**
 * Lets browsers use the API from a list of addresses instead of from any
 * website. Devices and servers send no origin, so nothing changes for them.
 */
export const allowOrigins = async (
  req: ExpressRequest,
  res: ExpressResponse,
  next: ExpressNext,
) => {
  const { origin } = req.headers;
  if (!origin) {
    return next();
  }
  res.setHeader("Vary", "Origin");
  try {
    if (await isAllowed(origin, req.headers.host)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    } else {
      mention(origin);
    }
  } catch (e) {
    return next(e);
  }
  if (req.method !== "OPTIONS") {
    return next();
  }
  // The browser asks first whether it may send the real request.
  const headers = req.headers["access-control-request-headers"];
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,HEAD,PUT,PATCH,POST,DELETE",
  );
  if (headers) {
    res.setHeader("Access-Control-Allow-Headers", headers);
  }
  res.status(204).end();
};
