// The container that builds firmware. The build runs code of other people.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildOrder } from "./support/api.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const KEY = "-----BEGIN KEY-----\r\nline-one-of-the-key\r\n-----END KEY-----";
const order = (sshKey) => ({
  repository: { url: "git@example.test:team/firmware.git", branch: "main", sshKey },
  device: { identity: "station-1", name: "Station" },
  profile: { script: "[env:board]\nboard = x" },
  certificates: { "device-cert.pem": "c" },
});
const build = (values) => {
  const run = spawnSync(
    "docker",
    ["run", "--rm", "-i", "--pull=never", "--network", "none", "-w", "/workspace", "-v", `${at("./support/builder")}:/test:ro`, "-v", `${at("../build-system/hyphen")}:/server:ro`, "-e", "PYTHONDONTWRITEBYTECODE=1", "python:3.11-slim", "python", "/test/build.py"],
    { input: JSON.stringify(values), encoding: "utf8" },
  );
  const result = run.stdout.split("\n").find((line) => line.startsWith("RESULT"));
  assert.ok(result, run.stderr.slice(-2000));
  return JSON.parse(result.slice(6));
};
const ran = ({ seen }, start) => seen.filter((s) => s.ran.startsWith(start));

test("the code and the libraries are fetched with the key, and the build can't see it", () => {
  const result = build(order(KEY));
  const [added] = ran(result, "ssh-add");
  assert.equal(added?.given, "-----BEGIN KEY-----\nline-one-of-the-key\n-----END KEY-----\n");
  assert.deepEqual(result.seen.map((s) => s.ran.split(" ").slice(0, 2).join(" ")).filter((s) => !s.startsWith("ssh-add")), [
    "ssh-agent -s",
    "git clone",
    "pio pkg",
    "ssh-agent -k",
    "pio run",
    "pio run",
  ]);
  for (const step of result.seen) {
    assert.deepEqual([step.disk, step.processes], [[], []], step.ran);
    assert.ok(!step.home.includes(".gitconfig"), step.ran);
  }
  for (const start of ["git clone", "pio pkg"]) assert.ok(ran(result, start)[0].agent, start);
  for (const step of ran(result, "pio run")) assert.equal(step.agent, null);
  assert.deepEqual(result.files, ["firmware.bin"]);
});

test("a public repository needs no key, and a library that fails is left to the build", () => {
  const result = build({ ...order(""), noLibraries: true });
  assert.deepEqual(result.seen.map((s) => s.ran), ["git clone -b main git@example.test:team/firmware.git repo", "pio pkg install", "pio run", "pio run -t buildfs -v"]);
  assert.deepEqual(result.files, ["firmware.bin"]);
});

test("a build that fails leaves nothing that looks like firmware", () => {
  const result = build({ ...order(""), fails: "run" });
  assert.deepEqual([result.status, result.files], ["failed", null]);
  assert.equal(ran(result, "pio run").length, 1, "it stops there");
});

test("firmware without files of its own is still firmware", () => {
  const result = build({ ...order(""), fails: "run -t buildfs" });
  assert.deepEqual([result.status, result.files], ["done", ["firmware.bin"]]);
});

test("what is sent to the container isn't in the command, where everyone in it can read it", async () => {
  const values = order(KEY + "é");
  const { command, sent } = await buildOrder(values);
  assert.doesNotMatch(JSON.stringify(command), /line-one-of-the-key|station-1/);
  assert.deepEqual(JSON.parse(sent), values);
  assert.ok(command.join(" ").includes(String(Buffer.byteLength(sent))), "it says how much comes");
});
