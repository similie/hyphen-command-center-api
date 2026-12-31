// Another copy of the API on the same database and Redis, as on a real install.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { stack } from "./api.mjs";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
/** `stop` is as sudden as when a computer goes off. */
export const secondCopy = async (settings = {}) => {
  const [port, controlPort] = await Promise.all([freePort(), freePort()]);
  const env = { ...stack.env, ...settings, SERVICE_PORT: String(port), TEST_CONTROL_PORT: String(controlPort) };
  const copy = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "test/support/serve.ts"], { env, stdio: "ignore", detached: true });
  const control = `http://127.0.0.1:${controlPort}`;
  const gone = new Promise((resolve) => copy.once("exit", resolve));
  const stop = async () => {
    if (copy.exitCode === null && copy.signalCode === null) process.kill(-copy.pid, "SIGKILL");
    await gone;
  };
  for (let i = 0; !(await fetch(`${control}/calls`).then(({ ok }) => ok, () => false)); i++) {
    if (i > 150) {
      await stop();
      throw new Error("the second copy did not start");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { api: `http://127.0.0.1:${port}/api/v2/`, control, stop };
};
