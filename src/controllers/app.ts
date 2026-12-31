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
import { give, order, takeBack } from "../services/apps/orders";
import * as read from "../services/apps/read";
import { type App, appIn, type Counted, countCall } from "../services/apps/who";
import { isId, refuse } from "../services/check";
import { keepBack } from "../services/commands";

/** When nobody waits for the answer any more. */
const leaving = (res: ExpressResponse) => {
  const gone = new AbortController();
  res.once("close", () => gone.abort());
  return gone.signal;
};
const answer = async <T>(res: ExpressResponse, work: (app: App) => T | Promise<T>, what?: Counted): Promise<T> => {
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
    const gone = leaving(res);
    return answer(res, (app) => listen(app, name, body, gone), "listens");
  }
  @Delete("/listeners/:name")
  public endListener(@Param("name") name: string, @Res() res: ExpressResponse) {
    return answer(res, (app) => endListener(app, name));
  }
  /** Runs a function on a device, or asks it for a variable. */
  @HttpCode(200)
  @Post("/devices/:device/orders")
  public give(@Param("device") device: string, @Body() body: unknown, @Res() res: ExpressResponse) {
    const gone = leaving(res);
    return answer(res, (app) => give(app, device, body, res, gone));
  }
  @Get("/orders/:id")
  public order(@Param("id") id: string, @Req() { query }: ExpressRequest, @Res() res: ExpressResponse) {
    const gone = leaving(res);
    return answer(res, (app) => order(app, id, query, gone));
  }
  @Delete("/orders/:id")
  public takeBack(@Param("id") id: string, @Res() res: ExpressResponse) {
    return answer(res, (app) => takeBack(app, id));
  }
}

/** What Command Center asks when an admin pauses an app, ends it or lets it do less. */
@Service()
@JsonController("apps")
export class AppsController {
  /** Those that can still go out. */
  @Delete("/:id/orders")
  public async keepBack(@Param("id") id: string) {
    if (!isId(id)) refuse("There is no such app");
    return { canceled: await keepBack({ app: id }) };
  }
}
