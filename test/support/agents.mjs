// An assistant such as Claude that talks MCP, in the version of 2026 or the one before.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ROLE, sign, stack } from "./api.mjs";

const NOW = "2026-07-28";
const BEFORE = "2025-11-25";

/** The session Command Center gives to a call of an agent. */
export const agent = (values = {}, { role = ROLE.MANAGER, uid = randomUUID() } = {}) =>
  sign({ uid, user: { uid, name: "Ana", role }, agent: { id: randomUUID(), name: "Test agent", sites: null, may: "look", ...values } }, "1m");

export const ask = async (method, params = {}, { as = agent(), before = false } = {}) => {
  const about = params.name;
  const meta = {
    "io.modelcontextprotocol/protocolVersion": NOW,
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const res = await fetch(`${stack.api}mcp`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: {
      authentication: `Bearer ${as}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(before
        ? method !== "initialize" && { "mcp-protocol-version": BEFORE }
        : { "mcp-protocol-version": NOW, "mcp-method": method, ...(about && { "mcp-name": about }) }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: before ? params : { ...params, _meta: meta } }),
  });
  const text = await res.text();
  const line = text.split("\n").find((one) => one.startsWith("data: {"));
  let json;
  try {
    json = JSON.parse(line ? line.slice(6) : text);
  } catch {}
  return { status: res.status, text, result: json?.result, error: json?.error };
};

/** What a tool answers, read as JSON. */
export const use = async (name, args = {}, options) => {
  const { status, text, result } = await ask("tools/call", { name, arguments: args }, options);
  assert.equal(status, 200, text);
  assert.ok(!result?.isError, text);
  assert.ok(result.content[0].text.length <= 8000, `${name} answers with ${result.content[0].text.length} characters`);
  return JSON.parse(result.content[0].text);
};
/** Why a tool didn't do it, in a sentence for the assistant. */
export const refusal = async (name, args, options) => {
  const { status, text, result } = await ask("tools/call", { name, arguments: args }, options);
  assert.equal(status, 200, text);
  assert.equal(result?.isError, true, text);
  return result.content[0].text;
};
