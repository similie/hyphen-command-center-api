// The real API with stand-ins for AWS, MQTT and Docker. A second local port
// tells the tests what the stand-ins were asked to do and which routes exist.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { RC } from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";
import { DeviceController } from "src/controllers";
import { IdentityCertificates } from "src/models";
import { MqttClientManager } from "src/mqtt";
import {
  CertificateManager,
  CertificateManagerBase,
  DeviceShadowManager,
  PlatformIOBuilder,
  ServiceRunner,
  startServer,
} from "src/services";
import { forgetCalls } from "src/services/agents/record";
import { forgetEvents, forgetListeners } from "src/services/events";
import { runCode } from "src/services/flows/box";
import { forgetOld, lookEverywhere } from "src/services/flows/line";
import { runFlow } from "src/services/flows/run";
import { addService, checkService } from "src/services/flows/services";
import { readTemplate } from "src/services/flows/templates";
import { startFlows } from "src/services/flows/work";
import { countHours } from "src/services/history/hours";
import { dropOldBuilds } from "src/services/firmware/builds";
import { lookForFirmware } from "src/services/firmware/look";
import { startHistory } from "src/services/history/work";
import { checkProblems, startProblemCheck } from "src/services/problem-check";

const calls: { what: string; detail: unknown }[] = [];
const note = (what: string, detail: unknown) => calls.push({ what, detail });

// Firmware orders are signed with the key of the device, so it must be real.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

class PretendCertificates extends CertificateManagerBase {
  id = "00000000-0000-4000-8000-000000000001";
  async terminateDevice(device: any) {
    note("certificate removed", device.identity);
  }
  async terminateCertificate(identity: string) {
    note("certificate removed", identity);
    await IdentityCertificates.delete({ identity });
  }
  async provisionDeviceCertificate({ identity }: any) {
    note("certificate made", identity);
    return IdentityCertificates.create({
      name: identity,
      identity,
      cert: "test certificate",
      key,
      ca: "test ca",
      certId: `id-${identity}`,
      certArn: `arn-${identity}`,
    }).save();
  }
}
CertificateManager.init(new PretendCertificates());
(MqttClientManager as any).client = {
  publish: (topic: string, message: string, options?: object, done?: () => void) => {
    note("published", { topic, message, ...(options && { options }) });
    done?.();
  },
};
(MqttClientManager as any).serviceRunner = { addToQueue: (topic: string) => note("queued", topic) };
(PlatformIOBuilder as any).runBuildContainer = async (payload: any, res: any) => {
  note("built", { device: payload.device.identity, sshKey: payload.repository.sshKey, script: payload.profile.script });
  note("passwords", payload.passwords);
  res.write("data: Build complete\n\n");
  res.write(`data: __BUILD_ID__:${randomUUID()}\n\n`);
};

const storage = RC.getMetadataArgsStorage();
const routes = storage.actions.map((action) => ({
  method: action.type.toUpperCase(),
  path: `${storage.controllers.find((c) => c.target === action.target)?.route}${action.route === "/" ? "" : action.route}`,
}));

// Two routes somebody adds without saying who may use them.
(DeviceController.prototype as any).unlisted = async () => ({ reached: true });
RC.Get("/unlisted")(DeviceController.prototype, "unlisted");
class UnlistedController {
  read() {
    return { reached: true };
  }
}
RC.JsonController("unlisted")(UnlistedController);
RC.Get("/")(UnlistedController.prototype, "read");

const { Ellipsies } = await import("@similie/ellipsies");
const toFunctions = Ellipsies.toFunctions;
Ellipsies.toFunctions = (entities) => {
  const list = toFunctions.call(Ellipsies, entities);
  return list.includes(DeviceController) ? [...list, UnlistedController] : list;
};
(await import("@similie/ellipsies")).Service()(UnlistedController);

const ellipsies = await startServer();
await RedisCache.init();
await ellipsies.start();
// As a package from HYPHEN_MODULES does it.
addService(
  {
    format: 1,
    name: "notebook",
    title: "Notebook",
    fields: [{ key: "book" }],
    signIn: { kind: "headers", fields: [{ key: "pen" }] },
    actions: [
      { name: "write", title: "Write", uses: ["send", "ask"], fields: [{ key: "line" }] },
      { name: "jot", title: "Jot down", fields: [{ key: "line" }], limits: { perSecond: 3 } },
    ],
  },
  {
    jot: async ({ step }) => note("jotted", { ...step, at: Date.now() }),
    write: async ({ signal: _signal, ...order }) => {
      note("written", order);
      if (order.step.line === "broken") throw new Error(`The pen ${order.secrets.pen} is broken`);
      return { page: 7 };
    },
  },
);
await startFlows();

/** Redis takes its time with what a step remembers. */
let slow = 0;
const setInRedis = RedisCache.set.bind(RedisCache);
RedisCache.set = async (key, ...rest) => {
  if (slow && key.startsWith("flow-memory:")) await new Promise((resolve) => setTimeout(resolve, slow));
  return setInRedis(key, ...rest);
};

/** One message through a drawing, with a world that a test makes up. */
const runOnce = async ({ document, message, found = {}, around = { device: null, received: null }, memory = {}, answers = {}, meaning = {}, entry, now = Date.now() }: any) => {
  const asked: unknown[] = [];
  const outcome = await runFlow(document, { message, found }, around, {
    now,
    recall: async (name) => memory[name] ?? null,
    meaning: (id) => meaning[id] ?? [],
    code: runCode,
    service: (connection) => connection,
    ask: async (connection, action, content, before) => {
      asked.push({ connection, action, content, before });
      return answers[connection] ?? { answer: null };
    },
  }, entry);
  return { ...outcome, asked, memory: Object.fromEntries(outcome.memory) };
};

createServer(async (req, res) => {
  const url = new URL(req.url!, "http://control");
  const answer = (value: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(value ?? null));
  try {
    if (url.pathname === "/routes") return answer(routes);
    if (url.pathname === "/calls") return answer(req.method === "DELETE" ? calls.splice(0) : calls);
    let body = "";
    for await (const chunk of req) body += chunk;
    if (url.pathname === "/sql") {
      const { text, values } = JSON.parse(body);
      return answer(await ellipsies.pgManager.datasource.query(text, values));
    }
    if (url.pathname === "/device-message") {
      const { topic, message } = JSON.parse(body);
      return answer(await DeviceShadowManager.get.processEvents(topic, message) /* text, as the queue delivers it */);
    }
    if (url.pathname === "/device-bytes") {
      const { topic, hex } = JSON.parse(body);
      const _queue_local = {
        add: (_: string, given: { topic: string; message: string }) =>
          DeviceShadowManager.get.processEvents(given.topic, given.message),
      };
      await ServiceRunner.prototype.addToQueue.call({ _queue_local } as any, topic, Buffer.from(hex, "hex"));
      return answer({});
    }
    if (url.pathname === "/broker-message") {
      const { topic, message } = JSON.parse(body);
      return answer(MqttClientManager.received(topic, Buffer.from(message)));
    }
    if (url.pathname === "/build-order") {
      const given = { command: [] as string[], sent: "" };
      const stream = { write: (part: any) => (given.sent += part), end: (part: any = "") => (given.sent += part) };
      const exec = async ({ Cmd }: any) => ((given.command = Cmd), { start: async () => stream });
      await PlatformIOBuilder.executePayload(JSON.parse(body), { exec } as any);
      return answer(given);
    }
    if (url.pathname === "/forget-finished") return answer(await (DeviceShadowManager.get as any).forgetFinished());
    if (url.pathname === "/run-flow") return answer(await runOnce(JSON.parse(body)));
    if (url.pathname === "/check-service" || url.pathname === "/check-template") {
      const check = url.pathname === "/check-service" ? checkService : readTemplate;
      try {
        await check(JSON.parse(body));
        return answer({ fine: true });
      } catch (e: any) {
        return answer({ reason: e.message });
      }
    }
    if (url.pathname === "/slow-memory") return answer((slow = JSON.parse(body).ms));
    if (url.pathname === "/look-everywhere") return answer(await lookEverywhere());
    if (url.pathname === "/forget-old") return answer(await Promise.all([forgetOld(), forgetCalls(), forgetEvents(), forgetListeners()]));
    if (url.pathname === "/connected") {
      (MqttClientManager as any).client.connected = JSON.parse(body).connected;
      return answer(null);
    }
    if (url.pathname === "/patience") {
      const { seconds } = JSON.parse(body);
      if (seconds) process.env.AGENT_ANSWER_SECONDS = String(seconds);
      else delete process.env.AGENT_ANSWER_SECONDS;
      return answer(null);
    }
    if (url.pathname === "/secret-key") {
      const { key } = JSON.parse(body);
      const before = process.env.ENV_SECRET_KEY;
      if (key === null) delete process.env.ENV_SECRET_KEY;
      else process.env.ENV_SECRET_KEY = key;
      return answer(before);
    }
    if (url.pathname === "/check-problems") return answer(await checkProblems());
    if (url.pathname === "/start-problem-check") return answer(await startProblemCheck());
    if (url.pathname === "/count-hours") return answer(await countHours());
    if (url.pathname === "/look-for-firmware") return answer(await lookForFirmware());
    if (url.pathname === "/drop-old-builds") return answer(await dropOldBuilds());
    if (url.pathname === "/start-history") return answer(await startHistory());
    res.writeHead(404).end();
  } catch (e: any) {
    res.writeHead(500).end(e.message);
  }
}).listen(Number(process.env.TEST_CONTROL_PORT), "127.0.0.1");
