import {
  And,
  EllipsiesController,
  EllipsiesExtends,
  Equal,
  ExpressRequest,
  FindOperator,
  InternalServerError,
  ControllerFunctionNames,
  Like,
  Not,
  QueryAgent,
} from "@similie/ellipsies";
import { DeviceStream } from "src/models";
import { Role } from "../middleware/role";

/** Commands to a device, and their answers, can hold passwords. */
const COMMANDS = ["%/Post/Function/%", "%/Post/Variable/%"];

class WithoutCommands extends QueryAgent<DeviceStream> {
  public override get where() {
    return (super.where ?? [{}]).map((asked) => {
      const { topic } = asked;
      const wanted =
        topic === undefined
          ? []
          : [topic instanceof FindOperator ? topic : Equal(topic as string)];
      const others = COMMANDS.map((pattern) => Not(Like(pattern)));
      return { ...asked, topic: And<string>(...wanted, ...others) };
    });
  }
}

const agentFor = async (req: ExpressRequest) => {
  const query = await QueryAgent.validateQuery<DeviceStream>(req);
  const seesCommands = req.user?.role >= Role.MANAGER;
  return new (seesCommands ? QueryAgent : WithoutCommands)<DeviceStream>(
    DeviceStream,
    query,
  );
};

@EllipsiesExtends("streams")
export default class DeviceStreamController extends EllipsiesController<DeviceStream> {
  public constructor() {
    super(DeviceStream, [
      ControllerFunctionNames.FIND,
      ControllerFunctionNames.SCHEMA,
      ControllerFunctionNames.COUNT,
    ]);
  }

  public override async find(req: ExpressRequest) {
    try {
      const agent = await agentFor(req);
      return (await agent.getObjects()) as DeviceStream[];
    } catch (error) {
      throw new InternalServerError((error as Error).message);
    }
  }

  public override async count(req: ExpressRequest) {
    try {
      return await (await agentFor(req)).count();
    } catch (error) {
      throw new InternalServerError((error as Error).message);
    }
  }
}
