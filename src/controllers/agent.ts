import {
  Body,
  Delete,
  type ExpressRequest,
  type ExpressResponse,
  Get,
  JsonController,
  Param,
  Post,
  Put,
  QueryParam,
  Req,
  Res,
  Service,
} from "@similie/ellipsies";
import { changeRules } from "../services/agents/brakes";
import { recordOf } from "../services/agents/record";
import { type Rules, rulesNow } from "../services/agents/rules";
import { answerAgent } from "../services/agents/serve";
import { agentIn } from "../services/agents/who";
import { refuse, isId } from "../services/check";
import { keepBack } from "../services/commands";

/** Where assistants such as Claude come in, by the Model Context Protocol. */
@Service()
@JsonController("mcp")
export class AgentController {
  @Post("")
  public answer(@Req() req: ExpressRequest, @Res() res: ExpressResponse) {
    return answerAgent(req, res, agentIn(res.locals.user)!);
  }
}

const USER_MANAGER = 4;
/** Whoever manages people is asked about every agent, and others about their own. */
const only = (res: ExpressResponse): string | undefined => {
  const { uid, role } = res.locals.user.user;
  return role >= USER_MANAGER ? undefined : uid;
};

/** What people see and decide about agents. */
@Service()
@JsonController("agents")
export class AgentsController {
  @Get("/rules")
  public async rules(): Promise<Rules> {
    return rulesNow();
  }
  @Put("/rules")
  public async change(@Body() body: unknown): Promise<Rules> {
    return changeRules(body);
  }
  /** A brake for everyone who can connect one. Only an admin lets go of it. */
  @Post("/stop")
  public async stop(): Promise<Rules> {
    return changeRules({ stopped: true });
  }

  @Get("/:id/calls")
  public async calls(
    @Param("id") id: string,
    @QueryParam("before") before: string,
    @Res() res: ExpressResponse,
  ) {
    return recordOf(id, { before, person: only(res) });
  }
  /** Those that still wait for their device. */
  @Delete("/:id/orders")
  public async keepBack(@Param("id") id: string, @Res() res: ExpressResponse) {
    if (!isId(id)) refuse("There is no such agent");
    return { canceled: await keepBack({ agent: id, person: only(res) }) };
  }
}
