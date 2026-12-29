import { lookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * The server can reach machines that people can't, such as its database. A
 * flow gets there only when an admin has put the address on the connection.
 */
const INSIDE = new BlockList();
for (const [net, size] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) INSIDE.addSubnet(net, size, "ipv4");
for (const [net, size] of [
  ["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 9], ["ff00::", 8],
] as const) INSIDE.addSubnet(net, size, "ipv6");

export const isInside = (ip: string) =>
  INSIDE.check(ip.split("%")[0], isIP(ip) === 6 ? "ipv6" : "ipv4");

const REASON = "is inside the network of this server. An admin can allow it on the connection.";
export class Inside extends Error {
  public constructor(host: string) {
    super(`${host} ${REASON}`);
  }
  /** What asks for the page only passes on the words. */
  public static isIn = (message: string) => message.includes(REASON);
}

/** As an admin writes it down: "192.168.1.20:1880", or without the port for each. */
const isAllowed = ({ hostname, port, protocol }: URL, allowed: string[]) => {
  const number = port || (protocol === "https:" ? "443" : "80");
  return [hostname, `${hostname}:${number}`].some((one) => allowed.includes(one.toLowerCase()));
};

/** Looks where a name leads while it connects, so it can't change in between. */
const guarded: LookupFunction = (host, options, done) =>
  lookup(host, { ...options, all: true }, (error, found: LookupAddress[]) => {
    if (error) return done(error, "", 4);
    if (found.some(({ address }) => isInside(address))) return done(new Inside(host), "", 4);
    if (options.all) return (done as unknown as (e: null, all: LookupAddress[]) => void)(null, found);
    done(null, found[0].address, found[0].family);
  });

/** For one request. Throws when the address isn't one to go to. */
export const agentFor = (url: URL, allowed: string[]) => {
  const { Agent } = url.protocol === "https:" ? https : http;
  if (isAllowed(url, allowed)) return new Agent();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isInside(host)) throw new Inside(host);
  return new Agent({ lookup: guarded });
};
