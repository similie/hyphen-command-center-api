import {
  EllipsiesController,
  EllipsiesExtends,
  ControllerFunctionNames,
  UseBefore,
  Body,
  BadRequestError,
  Post,
  InternalServerError,
  IModelUpdateValues,
  In,
} from "@similie/ellipsies";
import { Device, DeviceConfig } from "src/models";
import { DeviceShadowManager } from "src/services";
import { cancelCommand, giveCommand } from "../services/commands";
import { isId } from "../services/check";
import { DeviceConfigActionType } from "../models/types";

const isTopicPart = (value: unknown): value is string =>
  typeof value === "string" && /^[^/+#$\0]+$/.test(value);

/** Messages go to a device we know, never to a wildcard or a broker topic. */
const isDeviceTopic = async (topic: unknown) => {
  if (typeof topic !== "string" || /^\$|[+#\0]/.test(topic)) return false;
  const parts = topic.split("/").filter(Boolean);
  return Device.exists({ where: { identity: In(parts) } });
};

@EllipsiesExtends("devicesconfig")
export default class DeviceConfigController extends EllipsiesController<DeviceConfig> {
  public constructor() {
    super(DeviceConfig, [
      ControllerFunctionNames.FIND,
      ControllerFunctionNames.SCHEMA,
      ControllerFunctionNames.CREATE,
      ControllerFunctionNames.UPDATE,
    ]);
  }

  @UseBefore((req, res, next) => {
    if (res.locals.user && !req.body.user) {
      req.body.user = res.locals.user.uid;
    }
    next();
  })
  public override async create(
    @Body() config: Partial<DeviceConfig> & { wait?: unknown },
  ): Promise<DeviceConfig | DeviceConfig[]> {
    const { identity, actionName, actionType } = config;
    if (
      !isTopicPart(identity) ||
      !isTopicPart(actionName) ||
      !(await Device.exists({ where: { identity } }))
    ) {
      throw new BadRequestError("A known device and an action name are required");
    }
    if (
      actionType &&
      !Object.values(DeviceConfigActionType).includes(actionType as DeviceConfigActionType)
    ) {
      throw new BadRequestError("Unknown action type");
    }
    const { data, user, wait } = config;
    return giveCommand({ identity, actionName, actionType, data, user, wait: wait === true });
  }

  public override async update(
    body: IModelUpdateValues<DeviceConfig>,
  ): Promise<DeviceConfig | DeviceConfig[] | null> {
    if (!isId(body.query?.id)) {
      throw new BadRequestError("ID is required for update");
    }
    return cancelCommand(body.query.id);
  }

  @Post("/publish")
  public async publishConfig(
    @Body() body: { message: string; topic: string },
  ): Promise<{ ok: boolean }> {
    if (!body.topic) {
      throw new BadRequestError("Message and topic are required");
    }
    if (!(await isDeviceTopic(body.topic))) {
      throw new BadRequestError("The topic must name one of your devices");
    }

    try {
      await DeviceShadowManager.sendMQTTMessage(body.topic, body.message);
    } catch (error) {
      throw new InternalServerError(
        "Failed to publish config: " + (error as Error).message,
      );
    }
    return { ok: true };
  }
}
