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
  startServer,
} from "src/services";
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
  publish: (topic: string, message: string) => note("published", { topic, message }),
};
(MqttClientManager as any).serviceRunner = { addToQueue: (topic: string) => note("queued", topic) };
(PlatformIOBuilder as any).runBuildContainer = async (payload: any, res: any) => {
  note("built", { device: payload.device.identity, sshKey: payload.repository.sshKey, script: payload.profile.script });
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
    if (url.pathname === "/check-problems") return answer(await checkProblems());
    if (url.pathname === "/start-problem-check") return answer(await startProblemCheck());
    res.writeHead(404).end();
  } catch (e: any) {
    res.writeHead(500).end(e.message);
  }
}).listen(Number(process.env.TEST_CONTROL_PORT), "127.0.0.1");
