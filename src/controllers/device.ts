import {
  BadRequestError,
  EllipsiesController,
  IModelSeekValues,
  IModelUpdateValues,
  EllipsiesExtends,
  Post,
  Body,
  QueryAgent,
  Param,
  UseBefore,
  InternalServerError,
  Req,
  ExpressRequest,
  Res,
  Get,
  Delete,
  Put,
  ExpressResponse,
} from "@similie/ellipsies";
import { Device, DeviceProfile } from "../models/device";
import { UUID } from "@similie/hyphen-command-server-types";
import { DeviceConfig, SourceRepository } from "src/models";
import { DeviceSensor, Sensor } from "src/models/sensor";
import { PlatformIOBuilder } from "src/services";
import { DeviceContentItems } from "../models/types";

/** The fixed words in the addresses that devices and this service use. */
const ADDRESS_WORDS =
  /^(hy|config|post|get|function|variable|result|register|maintain|ota|ack|time|devices|all)$/i;

/**
 * An identity ends up in message addresses, file names and firmware, so it
 * can't be a word or a sign that means something there.
 */
const checkIdentity = (values?: object) => {
  for (const device of [values ?? {}].flat()) {
    const { identity } = device as { identity?: unknown };
    if (identity === undefined) continue;
    if (
      typeof identity !== "string" ||
      !/^[\w][\w.:-]*$/.test(identity) ||
      ADDRESS_WORDS.test(identity)
    ) {
      throw new BadRequestError("This can't be the identity of a device");
    }
  }
};

@EllipsiesExtends("repositories")
export class RepositoryController extends EllipsiesController<SourceRepository> {
  public constructor() {
    super(SourceRepository);
  }

  /** The saved key is never sent out, so an empty box means "keep it". */
  public override async updateOne(
    id: number,
    body: Partial<SourceRepository>,
  ): Promise<SourceRepository | null> {
    const { sshKey, ...rest } = body;
    return super.updateOne(id, sshKey ? body : rest);
  }
}

@EllipsiesExtends("deviceprofiles")
export class DeviceProfileController extends EllipsiesController<DeviceProfile> {
  public constructor() {
    super(DeviceProfile);
  }
}

@EllipsiesExtends("devices")
export class DeviceController extends EllipsiesController<Device> {
  public constructor() {
    super(Device);
  }

  @UseBefore((req, res, next) => {
    if (res.locals.user && !req.body.owner) {
      req.body.owner = res.locals.user.uid;
    }
    next();
  })
  public override async create(@Body() body: Partial<Device>): Promise<Device> {
    checkIdentity(body);
    const device = await Device.createDevice(body);
    return device;
  }

  public override async seek(body: IModelSeekValues<Device>) {
    checkIdentity(body?.initialValues);
    return super.seek(body);
  }

  public override async update(body: IModelUpdateValues<Device>) {
    checkIdentity(body?.update);
    return super.update(body);
  }

  public override async updateOne(id: number, body: Partial<Device>) {
    if (body?.identity !== undefined) {
      const where = { id: id as unknown as UUID };
      const current = await Device.findOne({ where });
      if (body.identity !== current?.identity) checkIdentity(body);
    }
    return super.updateOne(id, body);
  }

  public override async destroyOne(
    @Param("id") id: number | UUID,
  ): Promise<Device | null> {
    try {
      const agent = new QueryAgent<Device>(Device, { where: { id } });
      const device = await agent.destroyById();
      await Device.destroyDevice(device);
      return device;
    } catch (error: any) {
      console.error("Destroy Error", error.message);
      throw new InternalServerError(error.message);
    }
  }

  @Get("/statistics")
  public async getDeviceStatistics(): Promise<{ totalDevices: number }> {
    return Device.deviceStatistics();
  }

  @Get("/details/:identity")
  public async getDeviceDetails(
    @Param("identity") identity: string,
  ): Promise<DeviceContentItems> {
    return Device.deviceDetails(identity);
  }

  @Post("/invalidate-certificate")
  public async rebuildCertificate(
    @Body() body: Partial<Device>,
  ): Promise<Device[]> {
    return Device.buildCertificateForDevice(body);
  }

  @Get("/sensor/:id")
  public async getDeviceSensors(
    @Param("id") deviceId: string,
  ): Promise<{ device: Device; sensors: Sensor[] }> {
    return Device.getSensorsForDevice(deviceId);
  }

  @Get("/ota/:deviceId/:buildId")
  public async getDevicesForOtaUpdate(
    @Param("deviceId") deviceId: string,
    @Param("buildId") buildId: string,
    @Res() res: ExpressResponse,
  ): Promise<ExpressResponse> {
    console.log(
      `Getting OTA update for device ${deviceId} and build ${buildId}`,
    );
    return Device.getDevicesForOtaUpdate(deviceId, buildId, res);
  }

  @Post("/ota")
  public async createOtaUpdate(
    @Body() body: { deviceId: string; buildId: string; host: string },
    @Req() req: ExpressRequest,
  ): Promise<DeviceConfig> {
    console.log("Creating OTA Update for device:", body, req.user);
    return await Device.generateDeviceOTAConfig(body, req.user);
  }

  @Post("/timezone")
  public async updateTimezoneOnDevice(
    @Body() body: { tz: number; deviceId: string },
    @Res() res: ExpressResponse,
  ): Promise<DeviceConfig | DeviceConfig[]> {
    return Device.updateTimezoneOnDevice(
      body.tz,
      body.deviceId,
      res.locals.user?.uid,
    );
  }

  @Post("/sensor")
  public async addSensorToDevice(
    @Body() body: { deviceId: string; identity: string },
    @Res() res: ExpressResponse,
  ): Promise<{ device: Device; sensor: DeviceSensor }> {
    return Device.addSensorToDevice(
      body.deviceId,
      body.identity,
      res.locals.user?.uid,
    );
  }

  @Put("/sensor")
  public async syncSensorWithDevice(
    @Body() body: { deviceId: string },
    @Res() res: ExpressResponse,
  ): Promise<Device> {
    return Device.syncSensorWithDevice(body.deviceId, res.locals.user?.uid);
  }

  @Delete("/sensor")
  public async removeSensorFromDevice(
    @Body() body: { deviceId: string; sensorKey: string },
    @Res() res: ExpressResponse,
  ): Promise<{ device: Device; sensor: DeviceSensor }> {
    return Device.removeSensorFromDevice(
      body.deviceId,
      body.sensorKey,
      res.locals.user?.uid,
    );
  }

  @Get("/artifacts/:deviceId/:buildId")
  public async getArtifact(
    @Param("deviceId") deviceId: string,
    @Param("buildId") buildId: string,
    @Res() res: ExpressResponse,
  ): Promise<ExpressResponse> {
    return Device.getBuildArtifacts(deviceId, buildId, res);
  }

  @Post("/local-flash", { transformResponse: false, transformRequest: false })
  public async localFlash(
    @Req() req: ExpressRequest,
    @Res() res: ExpressResponse,
  ): Promise<ExpressResponse> {
    // Before the answer starts, so that a refusal can still say why.
    const payload = await Device.prepareBuild(req.body);
    res.writeHead(200, {
      "Content-Type": "text/event-stream", // or other appropriate
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    try {
      await PlatformIOBuilder.runBuildContainer(payload, res);
    } catch (err) {
      console.error("Error in localFlash:", err);
      if (!res.headersSent) {
        res.write(`event: error\ndata: ${err.message}\n\n`);
      }
    } finally {
      // Ensure we end the response exactly once
      if (!res.writableEnded) {
        res.end();
      }
    }
    return res;
  }
}
