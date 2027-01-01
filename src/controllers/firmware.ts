import {
  Body,
  Delete,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressRequest,
  type ExpressResponse,
  Get,
  Param,
  Post,
  Req,
  Res,
} from "@similie/ellipsies";
import { Firmware } from "../models";
import { type BoardFile, filesForBoard } from "../services/firmware/board";
import { lookNow } from "../services/firmware/look";
import {
  type FirmwareList,
  listFirmware,
  loadFirmware,
  removeFirmware,
  type ShownFirmware,
} from "../services/firmware/versions";

/** Finished firmware: built once, signed, and the same for every board of a kind. */
@EllipsiesExtends("firmware")
export default class FirmwareController extends EllipsiesController<Firmware> {
  public constructor() {
    super(Firmware, []);
  }

  @Get("/versions")
  public async list(): Promise<FirmwareList> {
    return listFirmware();
  }

  /** Looks for new versions now, instead of once a day. */
  @Post("/look")
  public async look(): Promise<FirmwareList> {
    return lookNow();
  }

  /** The file of a release, as it is, for a Hyphen without internet. Not as JSON, that is only read up to 100 KB. */
  @Post("/file")
  public async load(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<ShownFirmware> {
    return loadFirmware(req, res.locals.user.user);
  }

  @Delete("/versions/:id")
  public async remove(@Param("id") id: string): Promise<ShownFirmware> {
    return removeFirmware(id);
  }

  /** What goes onto one board over USB. `config` counts for this time only. */
  @Post("/versions/:id/board/:device")
  public async forBoard(
    @Param("id") id: string,
    @Param("device") device: string,
    @Body() body: { config?: unknown },
    @Res() res: ExpressResponse,
  ): Promise<{ files: BoardFile[] }> {
    res.setHeader("Cache-Control", "no-store");
    return filesForBoard(id, device, body?.config);
  }
}
