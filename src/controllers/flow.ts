import {
  Body,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressResponse,
  Get,
  NotFoundError,
  Param,
  Post,
  Put,
  Res,
} from "@similie/ellipsies";
import { Connection, Flow, FlowDelivery, FlowRun, FlowVersion } from "../models";
import type { FlowCheck, Service } from "../models/types";
import {
  allowInside,
  checkConnection,
  checkConnectionUnused,
  checkFlow,
  checkFlowDocument,
  publishFlow,
} from "../services/flows/manage";
import { allServices } from "../services/flows/services";
import { sendAgain } from "../services/flows/work";
import { CheckedController } from "./checked";

@EllipsiesExtends("flows")
export class FlowController extends CheckedController<Flow> {
  public constructor() {
    super(Flow);
  }
  protected override check(values: Partial<Flow>, ids?: string[]) {
    return checkFlow(values, ids);
  }

  /** What isn't right yet in a drawing, saved or not. */
  @Post("/check")
  public async checkDraft(@Body() body: { document?: unknown }): Promise<FlowCheck> {
    return checkFlowDocument(body?.document);
  }

  /** `version` is for going back to an earlier one. */
  @Post("/:id/publish")
  public async publish(
    @Param("id") id: string,
    @Body() body: { version?: string },
    @Res() res: ExpressResponse,
  ): Promise<Flow> {
    return publishFlow(id, body?.version, res.locals.user.user.name);
  }
}

/** Published drawings never change. */
@EllipsiesExtends("flowversions")
export class FlowVersionController extends EllipsiesController<FlowVersion> {
  public constructor() {
    super(FlowVersion);
  }
}

@EllipsiesExtends("flowruns")
export class FlowRunController extends EllipsiesController<FlowRun> {
  public constructor() {
    super(FlowRun);
  }
}

@EllipsiesExtends("flowdeliveries")
export class FlowDeliveryController extends EllipsiesController<FlowDelivery> {
  public constructor() {
    super(FlowDelivery);
  }

  @Post("/:id/again")
  public async again(@Param("id") id: string): Promise<FlowDelivery> {
    const delivery = await sendAgain(id);
    if (!delivery) throw new NotFoundError("There is no such message, or it isn't on the list");
    return delivery;
  }
}

@EllipsiesExtends("connections")
export class ConnectionController extends CheckedController<Connection> {
  public constructor() {
    super(Connection);
  }
  protected override check(values: Partial<Connection>, ids?: string[]) {
    return checkConnection(values, ids);
  }
  protected override async onRemoval(ids: string[]) {
    await checkConnectionUnused(ids);
    return undefined;
  }

  /** The services there are, as Command Center needs them for its forms. */
  @Get("/services")
  public async services(): Promise<Service[]> {
    return allServices();
  }

  @Put("/:id/inside")
  public async inside(@Param("id") id: string, @Body() body: { addresses?: unknown }): Promise<Connection> {
    return allowInside(id, body?.addresses);
  }
}
