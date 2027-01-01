import {
  Body,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressRequest,
  type ExpressResponse,
  Get,
  Param,
  Post,
  Put,
  Req,
  Res,
} from "@similie/ellipsies";
import { PublicPage } from "../models";
import {
  changeLink,
  keepPage,
  pageIn,
  type PageSettings,
  pageSettings,
  type ShownHistory,
  shownHistory,
  type ShownPage,
  shownPage,
} from "../services/public-pages";

/** What people without an account see of a device. */
@EllipsiesExtends("publicpages")
export default class PublicPageController extends EllipsiesController<PublicPage> {
  public constructor() {
    super(PublicPage, []);
  }

  @Get("/device/:device")
  public async own(@Param("device") device: string): Promise<PageSettings> {
    return pageSettings(device);
  }

  @Put("/device/:device")
  public async keep(@Param("device") device: string, @Body() body: unknown): Promise<PageSettings> {
    return keepPage(device, body);
  }

  @Post("/device/:device/link")
  public async link(@Param("device") device: string): Promise<PageSettings> {
    return changeLink(device);
  }

  /** The page of this call, for a visitor of Command Center. */
  @Get("/shown")
  public async shown(@Res() res: ExpressResponse): Promise<ShownPage> {
    return shownPage(pageIn(res.locals.user)!);
  }

  @Get("/history")
  public async history(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<ShownHistory> {
    return shownHistory(pageIn(res.locals.user)!, req.query);
  }
}
