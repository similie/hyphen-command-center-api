// Runs the API tests against the real server, with nothing live in reach.
//
//   node test/run.mjs                       every test
//   node test/run.mjs test/access.test.mjs  one file
//
// It starts a throwaway Postgres and Redis in Docker and the API on random
// local ports, then removes them. AWS, MQTT and Docker are stand-ins that only
// write down what they were asked to do (test/support/serve.ts). The API gets
// only the settings written below.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { door } from "./support/door.mjs";
import { makeKey } from "./support/firmware.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, ".env"))) {
  console.error(".env exists here, so the tests could reach real services. Stopping.");
  process.exit(2);
}

const id = `hyphen-api-test-${process.pid}`;
const home = mkdtempSync(join(tmpdir(), "hyphen-api-test-"));
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8" }).trim();
const started = [];
let api;

const container = (name, port, ...rest) => {
  const full = `${id}-${name}`;
  docker("run", "-d", "--rm", "--pull=never", "--name", full, "-p", `127.0.0.1::${port}`, ...rest);
  started.push(full);
  return docker("port", full, String(port)).split("\n")[0].split(":").pop();
};
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const until = async (what, check, seconds = 40) => {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${what} did not start: ${last?.message ?? "timed out"}`);
};

let stopping;
const stop = () =>
  (stopping ??= (async () => {
    api?.kill("SIGKILL");
    for (const name of started) {
      try {
        docker("rm", "-f", name);
      } catch {}
    }
    rmSync(home, { recursive: true, force: true });
  })());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop().then(() => process.exit(130)));

let code = 1;
const log = [];
const logFile = join(home, "api.log");
try {
  const dbPort = container("db", 5432, "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD=test", "-e", "POSTGRES_DB=hyphen_api", "postgres:16-alpine");
  const redisPort = container("redis", 6379, "redis:7-alpine");
  await until("Postgres", () => {
    docker("exec", `${id}-db`, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "hyphen_api", "-c", "select 1");
    return true;
  });

  const redis = await door(redisPort);
  const [port, control, releases] = [await freePort(), await freePort(), await freePort()];
  const firmwareKey = makeKey();
  const secret = "test-only-secret-test-only-secret-0123456789";
  const builds = join(home, "builds");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    DB_HOST: "127.0.0.1",
    DB_PORT: dbPort,
    DB_USER: "postgres",
    DB_PASSWORD: "test",
    DB_DATABASE: "hyphen_api",
    REDIS_CONFIG_URL: `redis://127.0.0.1:${redis.port}/1`,
    SERVICE_PORT: String(port),
    TEST_CONTROL_PORT: String(control),
    HOST_BUILDS_PATH: builds,
    JWT_CLIENT_SECRET: secret,
    ENV_SECRET_KEY: secret.slice(0, 32),
    ALLOWED_ORIGINS: "https://extra.example.test, https://other.example.test/",
    // Where a test can pretend to be GitHub.
    FIRMWARE_REPOSITORY: `http://127.0.0.1:${releases}/repos/somebody/firmware`,
    FIRMWARE_KEYS: firmwareKey.publicKey,
    AWS_EC2_METADATA_DISABLED: "true",
    COMMAND_ANSWER_SECONDS: "1",
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    ...JSON.parse(process.env.TEST_API_ENV ?? "{}"),
  };
  api = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "test/support/serve.ts"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  for (const stream of [api.stdout, api.stderr])
    stream.on("data", (d) => {
      log.push(d.toString());
      appendFileSync(logFile, d);
      if (process.env.VERBOSE) process.stderr.write(d);
    });
  let gone = false;
  api.on("exit", () => (gone = true));
  await until("The API", async () => {
    if (gone) throw new Error("it stopped");
    return (await fetch(`http://127.0.0.1:${control}/calls`)).ok;
  });

  const files = process.argv.slice(2);
  const list = files.length ? files : globSync("test/*.test.mjs", { cwd: root }).sort();
  const stack = { api: `http://127.0.0.1:${port}/api/v2/`, control: `http://127.0.0.1:${control}`, redis: `redis://127.0.0.1:${redisPort}/1`, redisDoor: redis.control, secret, builds, dbPort, log: logFile, env, firmwareKey, releases };
  code = await new Promise((resolve) =>
    spawn(process.execPath, ["--test", "--test-concurrency=1", ...list], {
      cwd: root,
      stdio: "inherit",
      env: { PATH: process.env.PATH, HYPHEN_TEST_STACK: JSON.stringify(stack) },
    }).on("exit", (c) => resolve(c ?? 1)),
  );
} catch (e) {
  console.error(`${e.message}\n${log.slice(-40).join("")}`);
} finally {
  await stop();
}
process.exit(code);
