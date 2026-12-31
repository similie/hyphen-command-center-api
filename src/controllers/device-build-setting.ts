import {
  Body,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressResponse,
  Get,
  Param,
  Put,
  Res,
} from "@similie/ellipsies";
import { DeviceBuildSetting } from "../models";
import {
  keepSettings,
  ownSettingCounts,
  ownSettings,
  type OwnSettings,
} from "../services/build-settings";

/** What a device is flashed with, where it differs from its profile. */
@EllipsiesExtends("buildsettings")
export default class DeviceBuildSettingController extends EllipsiesController<DeviceBuildSetting> {
  public constructor() {
    super(DeviceBuildSetting, []);
  }

  @Get("/device/:device")
  public async own(
    @Param("device") device: string,
    @Res() res: ExpressResponse,
  ): Promise<OwnSettings> {
    res.setHeader("Cache-Control", "no-store");
    return ownSettings(device);
  }

  /** Only what changes. `null` goes back to the value of the profile. */
  @Put("/device/:device")
  public async keep(
    @Param("device") device: string,
    @Body() body: { values?: unknown },
    @Res() res: ExpressResponse,
  ): Promise<OwnSettings> {
    return keepSettings(device, body?.values, res.locals.user.user);
  }

  @Get("/profile/:profile")
  public async counts(@Param("profile") profile: string): Promise<Record<string, number>> {
    return ownSettingCounts(profile);
  }
}
