import {
  type ExpressRequest,
  type ExpressResponse,
  Get,
  JsonController,
  Param,
  Req,
  Res,
  Service,
} from "@similie/ellipsies";
import { only } from "../services/apps/asked";
import * as read from "../services/apps/read";
import { type App, appIn, countCall } from "../services/apps/who";

const answer = async <T>(res: ExpressResponse, work: (app: App) => T | Promise<T>): Promise<T> => {
  const app = appIn(res.locals.user)!;
  res.setHeader("cache-control", "no-store");
  await countCall(app, res);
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
}
