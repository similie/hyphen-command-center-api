// What ends up in the log of the server, which more people can read.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ROLE, brokerMessage, call, createDevice, sign, stack, until } from "./support/api.mjs";

const { ADMIN } = ROLE;
const log = () => readFileSync(stack.log, "utf8");

test("a message is in the log with its topic and size, and without what it says", async () => {
  const { identity } = await createDevice();
  const topic = `Hy/Post/Reading/${identity}`, secret = `wifi-${randomUUID()}`;
  const message = JSON.stringify({ device: identity, payload: { pass: secret, note: sign({ a: 1 }) } });
  await brokerMessage(topic, message);
  await until("the topic is in the log", () => log().includes(topic));
  const line = log().split("\n").find((l) => l.includes(topic));
  assert.match(line, new RegExp(`${Buffer.byteLength(message)} bytes`));
  assert.ok(!log().includes(secret));
  assert.ok(!log().includes("eyJ"));
});

test("trying a decoder doesn't write its answer down", async () => {
  const secret = `value-${randomUUID()}`;
  const res = await call("POST", "decoders/test", { as: ADMIN, body: { payload: secret, topic: "a/b", decoder: { name: "x", codec: "return { said: payload.toString() }" } } });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.text.includes(secret));
  assert.ok(!log().includes(secret));
});
