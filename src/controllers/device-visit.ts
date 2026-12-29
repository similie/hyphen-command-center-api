import {
  Body,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressRequest,
  type ExpressResponse,
  Get,
  Post,
  Req,
  Res,
} from "@similie/ellipsies";
import { DeviceVisit } from "../models";
import {
  pairingKeys,
  recentVisits,
  recordVisit,
  type ShownVisit,
} from "../services/visits";

/** For the phone app. A visit is history, so nobody edits or removes one. */
@EllipsiesExtends("visits")
export default class DeviceVisitController extends EllipsiesController<DeviceVisit> {
  public constructor() {
    super(DeviceVisit, []);
  }

  /** What a phone needs to pair without a signal. */
  @Get("/keys")
  public async keys(
    @Res() res: ExpressResponse,
  ): Promise<{ device: string; key: string }[]> {
    res.setHeader("Cache-Control", "no-store");
    return pairingKeys();
  }

  /** The visits to one device, or the last one to each. */
  @Get("/recent")
  public async recent(@Req() req: ExpressRequest): Promise<ShownVisit[]> {
    return recentVisits(req.query);
  }

  @Post("/record")
  public async record(
    @Body() body: Record<string, unknown>,
    @Res() res: ExpressResponse,
  ): Promise<ShownVisit> {
    return recordVisit(body, res.locals.user.user);
  }
}
