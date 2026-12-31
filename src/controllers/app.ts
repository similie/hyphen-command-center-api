import {
  Body,
  Delete,
  type ExpressRequest,
  type ExpressResponse,
  Get,
  HttpCode,
  JsonController,
  Param,
  Post,
  Req,
  Res,
  Service,
} from "@similie/ellipsies";
import { only } from "../services/apps/asked";
import { endListener, listen, listeners } from "../services/apps/listen";
import * as read from "../services/apps/read";
import { type App, appIn, countCall } from "../services/apps/who";

const answer = async <T>(res: ExpressResponse, work: (app: App) => T | Promise<T>, what?: "listens"): Promise<T> => {
  const app = appIn(res.locals.user)!;
  res.setHeader("cache-control", "no-store");
  await countCall(app, res, what);
  return work(app);
};

/**
 * Where apps come in, mostly through the SDK. This is apart from what our own
 * pages ask, which can change with every version.
 */
@Service()
@JsonController("apps/v1")
export class AppController {
  @Get("")
  public about(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => (only(query), read.about(app)));
  }
  @Get("/sites")
  public sites(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => (only(query), read.sites(app)));
  }
  @Get("/profiles")
  public profiles(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => (only(query), read.profiles(app)));
  }
  @Get("/highlights")
  public highlights(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, () => (only(query), read.highlights()));
  }
  @Get("/devices")
  public devices(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => read.devices(app, query));
  }
  @Get("/devices/:device")
  public device(@Param("device") device: string, @Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => read.device(app, device, query));
  }
  @Get("/devices/:device/readings")
  public readings(@Param("device") device: string, @Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => read.readings(app, device, query));
  }
  @Get("/latest")
  public latest(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => read.latest(app, query));
  }
  @Get("/problems")
  public problems(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => read.problems(app, query));
  }
  @Get("/listeners")
  public listeners(@Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    return answer(res, (app) => (only(query), listeners(app)));
  }
  /** What is new. The answer can take a while, because it waits for something to happen. */
  @HttpCode(200)
  @Post("/listeners/:name")
  public listen(@Param("name") name: string, @Body() body: unknown, @Res() res: ExpressResponse) {
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    return answer(res, (app) => listen(app, name, body, gone.signal), "listens");
  }
  @Delete("/listeners/:name")
  public endListener(@Param("name") name: string, @Res() res: ExpressResponse) {
    return answer(res, (app) => endListener(app, name));
  }
}
