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
import DeviceSensorSetting from "src/models/device-sensor-setting";
import { checkDevice, checkProfile, forgetSource } from "src/services/check";
import { checkNoFlowsFrom } from "src/services/flows/manage";
import { afterMove } from "src/services/position";
import { addSensor, askForSensors, removeSensor } from "src/services/sensor";
import {
  dayOfReadings,
  latestReadings,
  saveSensorSetting,
  type DayOfReadings,
  type LatestReading,
} from "src/services/readings";
import {
  heardLastDay,
  measuredLastDay,
  type Measured,
  type Replay,
} from "src/services/replay";
import { historyOf, type History } from "src/services/history/look";
import { CheckedController } from "./checked";
import { PlatformIOBuilder } from "src/services";
import { DeviceContentItems } from "../models/types";
import { settingsToTry, tryNewSettings } from "src/services/firmware/settings";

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
export class DeviceProfileController extends CheckedController<DeviceProfile> {
  public constructor() {
    super(DeviceProfile);
  }
  protected override async check(values: Partial<DeviceProfile>) {
    return checkProfile(values);
  }
  protected override async onRemoval(ids: string[]) {
    await checkNoFlowsFrom("profile", ids);
    return () => forgetSource("profile", ids);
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
    await checkDevice(body);
    const device = await Device.createDevice(body);
    return device;
  }

  public override async seek(body: IModelSeekValues<Device>) {
    checkIdentity(body?.initialValues);
    await checkDevice(body?.initialValues);
    return super.seek(body);
  }

  public override async update(body: IModelUpdateValues<Device>) {
    checkIdentity(body?.update);
    await checkDevice(body?.update);
    const devices = await super.update(body);
    const changed = [devices ?? []].flat() as Device[];
    await afterMove(changed, body.update as Partial<Device>);
    await Device.forget(changed);
    return devices;
  }

  public override async updateOne(id: number, body: Partial<Device>) {
    await checkDevice(body);
    const where = { id: id as unknown as UUID };
    const current = await Device.findOne({ where });
    if (body?.identity !== undefined && body.identity !== current?.identity) {
      checkIdentity(body);
    }
    const device = await super.updateOne(id, body);
    await afterMove([device], body);
    if (current) await Device.forget([current]);
    return device;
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
  public async rebuildCertificate(@Body() body: { id: string }): Promise<Device[]> {
    return [await Device.renewCertificate(body.id)];
  }

  @Get("/sensor/:id")
  public async getDeviceSensors(
    @Param("id") deviceId: string,
  ): Promise<{
    device: Device;
    sensors: Sensor[];
    settings: DeviceSensorSetting[];
  }> {
    return Device.getSensorsForDevice(deviceId);
  }

  /**
   * The last reading of each device, as it was sent, with the sensors and
   * settings that say how to read it. For one site, profile, sensor or device,
   * or for all of them.
   */
  @Get("/latest")
  public async latest(@Req() req: ExpressRequest): Promise<LatestReading[]> {
    return latestReadings(req.query);
  }

  /** Every reading of one device in the last 24 hours. */
  @Get("/readings")
  public async readings(@Req() req: ExpressRequest): Promise<DayOfReadings> {
    return dayOfReadings(req.query);
  }

  /** One reading of a device over a day, a week, a month or a year. */
  @Get("/history")
  public async history(@Req() req: ExpressRequest): Promise<History> {
    return historyOf(req.query);
  }

  /** How long every device was silent, at each half hour of the last day. */
  @Get("/heard")
  public async heard(): Promise<Replay<number>> {
    return heardLastDay();
  }

  /** What one highlight was at each half hour of the last day. */
  @Get("/measured")
  public async measured(@Req() req: ExpressRequest): Promise<Replay<Measured>> {
    return measuredLastDay(req.query.highlight);
  }

  /** How this device shows one of its sensors. Nothing in it removes it. */
  @Put("/sensor-setting")
  public async setSensor(
    @Body() body: Record<string, unknown>,
  ): Promise<{ device: string; key: string }> {
    return saveSensorSetting(body);
  }

  @Get("/ota/:deviceId/:buildId")
  public async getDevicesForOtaUpdate(
    @Param("deviceId") deviceId: string,
    @Param("buildId") buildId: string,
    @Res() res: ExpressResponse,
  ): Promise<ExpressResponse> {
    return Device.getDevicesForOtaUpdate(deviceId, buildId, res);
  }

  @Post("/ota")
  public async createOtaUpdate(
    @Body() body: { deviceId: string; buildId?: string; firmware?: string; host: string },
    @Req() req: ExpressRequest,
  ): Promise<DeviceConfig> {
    return await Device.generateDeviceOTAConfig(body, req.user);
  }

  /** The settings that can change that way, by their name in the profile. */
  @Get("/settings/:deviceId")
  public async settingsToTry(@Param("deviceId") deviceId: string): Promise<Record<string, string>> {
    return settingsToTry(deviceId);
  }

  /** Such as the WiFi of its site, without new firmware. The device goes back when they don't work. */
  @Post("/settings")
  public async changeSettings(
    @Body() body: { deviceId?: unknown; values?: unknown },
    @Res() res: ExpressResponse,
  ): Promise<DeviceConfig> {
    return tryNewSettings(body ?? {}, res.locals.user.user);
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

  /** `command` is empty when this device doesn't take sensors from here. */
  @Post("/sensor")
  public async addSensorToDevice(
    @Body() body: { deviceId: string; identity: string; pin?: string },
    @Res() res: ExpressResponse,
  ): Promise<{ device: Device; sensor: DeviceSensor; command: DeviceConfig | null }> {
    return addSensor(body, res.locals.user?.uid);
  }

  @Put("/sensor")
  public async syncSensorWithDevice(
    @Body() body: { deviceId: string },
    @Res() res: ExpressResponse,
  ): Promise<Device & { command: DeviceConfig }> {
    return askForSensors(body.deviceId, res.locals.user?.uid) as Promise<
      Device & { command: DeviceConfig }
    >;
  }

  /** It stays on the list until the device confirms, unless `removed`. */
  @Delete("/sensor")
  public async removeSensorFromDevice(
    @Body() body: { deviceId: string; sensorKey: string; listOnly?: boolean },
    @Res() res: ExpressResponse,
  ): Promise<{
    device: Device;
    sensor: DeviceSensor;
    command: DeviceConfig | null;
    removed: boolean;
  }> {
    return removeSensor(body, res.locals.user?.uid);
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
