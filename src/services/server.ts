import {
  Ellipsies,
  COMMON_API_SERVICE_ROUTES, // /api/v2/
  DEFAULT_SERVICE_PORT,
} from "@similie/ellipsies";

import * as models from "../models";
import * as controllers from "../controllers";
import { AuthMiddleware } from "../middleware";
import { applyAccessRules } from "../middleware/access";
import { allowOrigins } from "../middleware/origins";
import { hideDatabaseDetails } from "./errors";
import { loadServices } from "./flows/services";
import { checkSettings } from "./settings";
import { checkTables, databaseSettings } from "./tables";
import { surviveOutages } from "./redis-outage";

export const startServer = async () => {
  // Otherwise answers about mistakes also say where in the code it went wrong.
  process.env.NODE_ENV ||= "production";
  checkSettings();
  hideDatabaseDetails();
  surviveOutages();
  await loadServices();
  const routePrefix =
    process.env.API_SERVICE_ROUTES || COMMON_API_SERVICE_ROUTES;
  const servicePort = process.env.SERVICE_PORT
    ? parseInt(process.env.SERVICE_PORT, 10)
    : DEFAULT_SERVICE_PORT;

  applyAccessRules();
  const ellipsies = new Ellipsies({
    controllers,
    models,
    port: servicePort,
    prefix: routePrefix,
    middleware: [allowOrigins, AuthMiddleware],
  });

  await checkTables();
  await ellipsies.setDataSource(databaseSettings(), { synchronize: false });

  console.log(
    `🚀 CommandCenter API running on http://localhost:${servicePort}${routePrefix}`,
  );

  // await ellipsies.start();

  return ellipsies;
};
