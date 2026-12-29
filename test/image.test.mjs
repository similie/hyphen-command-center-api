// What goes into the image, and what the API tells when something goes wrong.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { call, ROLE } from "./support/api.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("an answer about a mistake says what is wrong, not where the code is", async () => {
  const answers = await Promise.all([
    call("POST", "devices/invalidate-certificate", { as: ROLE.ADMIN, body: { id: "x" } }),
    call("GET", "devices/sensor/not-an-id", { as: ROLE.ADMIN }),
    call("GET", "there-is-nothing-here", { as: ROLE.ADMIN }),
  ]);
  for (const { text, status } of answers) {
    assert.ok(status >= 400, `${status}`);
    assert.doesNotMatch(text, /"stack"|node_modules|\.ts:\d|\bat .*\(/, text.slice(0, 200));
  }
  assert.equal(answers[0].json?.message, "There is no such device");
});

test("settings and keys on a computer stay out of an image that is built there", () => {
  const lines = read(".dockerignore").split("\n").map((line) => line.trim());
  for (const line of [".env", ".env.*", "**/*.pem", ".git", "node_modules"]) assert.ok(lines.includes(line), line);
});

test("only the packages on the list may run something while they are installed", () => {
  const dockerfile = read("Dockerfile");
  assert.doesNotMatch(dockerfile, /allow-all-builds/);
  for (const copy of dockerfile.match(/^COPY package\.json.*$/gm)) assert.match(copy, /pnpm-workspace\.yaml/);
  assert.ok(existsSync(new URL("../pnpm-workspace.yaml", import.meta.url)));
});
