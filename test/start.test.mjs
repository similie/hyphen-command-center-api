import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import jwt from "jsonwebtoken";
import { call, ROLE } from "./support/api.mjs";
import { randomUUID } from "node:crypto";

const root = new URL("..", import.meta.url).pathname;
/** Starts the API with nothing to connect to, and waits until it stops. */
const start = (env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "test/support/serve.ts"], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: "/nonexistent", DB_HOST: "127.0.0.1", DB_PORT: "9", REDIS_CONFIG_URL: "redis://127.0.0.1:9", TEST_CONTROL_PORT: "0", AWS_EC2_METADATA_DISABLED: "true", ...env },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    setTimeout(() => child.kill("SIGKILL"), 15000).unref();
    child.on("exit", (code) => resolve({ code, output }));
  });

test("the API doesn't start without a secret for sessions", async () => {
  const all = await Promise.all([{}, { JWT_CLIENT_SECRET: "" }].map((env) => start({ ENV_SECRET_KEY: "k".repeat(32), ...env })));
  for (const { code, output } of all) {
    assert.equal(code, 1, output.slice(-300));
    assert.match(output, /JWT_CLIENT_SECRET is missing/);
    assert.doesNotMatch(output, /ECONNREFUSED/, "it already tried to connect");
  }
});

test("it warns when saved secrets are kept with a published key", async () => {
  const [without, withKey] = await Promise.all([{}, { ENV_SECRET_KEY: "k".repeat(32) }].map((env) => start({ JWT_CLIENT_SECRET: "test-only-secret-0123456789", ...env })));
  assert.match(without.output, /ENV_SECRET_KEY is missing/);
  assert.doesNotMatch(withKey.output, /ENV_SECRET_KEY/);
});

test("a session signed with a published secret is refused", async () => {
  const uid = randomUUID();
  for (const secret of ["your_jwt_secret", "your-session-secret", "MySuperSecret"])
    assert.equal((await call("GET", "devices", { as: jwt.sign({ uid, user: { uid, role: ROLE.ADMIN } }, secret, { expiresIn: "1h" }) })).status, 401);
});
