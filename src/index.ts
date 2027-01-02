import { MqttClientManager } from "./mqtt";
import {
  AwsCertificateManager,
  startServer,
  // RedisCache,
  CertificateManager,
} from "./services";
import dotenv from "dotenv";
// import { LeaderElector } from "./services/leader-lock";
import {
  loadModulesFromEnv,
  shutdownModules,
  RedisCache,
  LeaderElector,
  type ModuleContext,
} from "@similie/hyphen-command-server-types";
import { addService } from "./services/flows/services";
import { startFlows } from "./services/flows/work";
import { startBuilds } from "./services/firmware/builds";
import { startFirmware } from "./services/firmware/look";
import { startHistory } from "./services/history/work";
import { startProblemCheck } from "./services/problem-check";
dotenv.config();

(async () => {
  const ellipsies = await startServer();
  // Initialize Certificate Manager. You can swap out AwsCertificateManager for another implementation if needed.
  CertificateManager.init(new AwsCertificateManager());

  const identity = await CertificateManager.instance.ensureDefaultIdentity();

  await MqttClientManager.connect(identity);
  await RedisCache.init();

  // ensure leader elector is initialized (you likely already do this lazily)
  const leader = LeaderElector.get();

  const ctx: ModuleContext & { addService: typeof addService } = {
    ellipsies,
    redis: RedisCache,
    leader,
    identity: identity,
    log: (msg, ...extra) => console.log(msg, ...(extra ?? [""])),
    /** A place that flows can send to or ask, for what needs code, such as a database. */
    addService,
  };

  const loaded = await loadModulesFromEnv(ctx);
  await ellipsies.start();
  await startProblemCheck();
  await startFlows();
  await startHistory();
  await startFirmware();
  await startBuilds();
  process.on("SIGTERM", async () => {
    try {
      await shutdownModules(ctx, loaded);
    } catch {}
    try {
      await ellipsies.shutdown();
      await leader?.shutdown?.();
    } catch {}
    process.exit(0);
  });
})();
