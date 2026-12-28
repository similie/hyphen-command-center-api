import {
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
import { DeviceProblem } from "../models";
import {
  closeProblem,
  recentProblems,
  releaseProblem,
  type ShownProblem,
  takeProblem,
} from "../services/problems";

/** Problems start and end by themselves, so there is nothing to create or edit. */
@EllipsiesExtends("problems")
export default class DeviceProblemController extends EllipsiesController<DeviceProblem> {
  public constructor() {
    super(DeviceProblem, []);
  }

  /** The open ones, and those that ended in the last 24 hours. */
  @Get("/recent")
  public async recent(@Req() req: ExpressRequest): Promise<ShownProblem[]> {
    return recentProblems(req.query);
  }

  @Post("/:id/take")
  public async take(
    @Param("id") id: string,
    @Res() res: ExpressResponse,
  ): Promise<ShownProblem> {
    return takeProblem(id, res.locals.user.user);
  }

  @Post("/:id/release")
  public async release(@Param("id") id: string): Promise<ShownProblem> {
    return releaseProblem(id);
  }

  @Post("/:id/close")
  public async close(@Param("id") id: string): Promise<ShownProblem> {
    return closeProblem(id);
  }
}
