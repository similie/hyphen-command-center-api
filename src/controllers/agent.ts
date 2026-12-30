import {
  type ExpressRequest,
  type ExpressResponse,
  JsonController,
  Post,
  Req,
  Res,
  Service,
} from "@similie/ellipsies";
import { answerAgent } from "../services/agents/serve";
import { agentIn } from "../services/agents/who";

/** Where assistants such as Claude come in, by the Model Context Protocol. */
@Service()
@JsonController("mcp")
export default class AgentController {
  @Post("")
  public answer(@Req() req: ExpressRequest, @Res() res: ExpressResponse) {
    return answerAgent(req, res, agentIn(res.locals.user)!);
  }
}
