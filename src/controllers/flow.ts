import {
  Body,
  EllipsiesController,
  EllipsiesExtends,
  type ExpressResponse,
  Get,
  Param,
  Post,
  Put,
  QueryParam,
  Res,
} from "@similie/ellipsies";
import { Connection, Flow, FlowDelivery, FlowRun, FlowVersion } from "../models";
import type { FlowAnswer, FlowCheck, FlowLive, FlowLogLine, FlowLost, FlowSummary, FlowTemplate, FlowTrial, Service, StoredMessage } from "../models/types";
import { type Again, again, drop } from "../services/flows/again";
import { answersOf } from "../services/flows/answers";
import { allLive, liveOf } from "../services/flows/live";
import { logOf } from "../services/flows/log";
import { lostOnes } from "../services/flows/lost";
import {
  allowInside,
  checkConnection,
  checkConnectionUnused,
  checkFlow,
  checkFlowDocument,
  publishFlow,
} from "../services/flows/manage";
import { countPast, sendPast, stopPast } from "../services/flows/past";
import { allServices } from "../services/flows/services";
import { allTemplates } from "../services/flows/templates";
import { messagesFor, tryFlow } from "../services/flows/try";
import { CheckedController } from "./checked";

@EllipsiesExtends("flows")
export class FlowController extends CheckedController<Flow> {
  public constructor() {
    super(Flow);
  }
  protected override check(values: Partial<Flow>, ids?: string[]) {
    return checkFlow(values, ids);
  }

  /** Drawings to start from. */
  @Get("/templates")
  public async templates(): Promise<FlowTemplate[]> {
    return allTemplates();
  }

  /** What isn't right yet in a drawing, saved or not. `flow` is the one it belongs to. */
  @Post("/check")
  public async checkDraft(@Body() body: { document?: unknown; flow?: unknown }): Promise<FlowCheck> {
    return checkFlowDocument(body?.document, body?.flow);
  }

  /** Stored messages that a drawing would get, the newest first. */
  @Post("/messages")
  public async messages(@Body() body: unknown): Promise<StoredMessage[]> {
    return messagesFor(body);
  }
  /** What every step makes of one message. Nothing is sent. */
  @Post("/try")
  public async tryOut(@Body() body: unknown): Promise<FlowTrial> {
    return tryFlow(body);
  }

  /** The last 24 hours of every flow. */
  @Get("/live")
  public async allLive(): Promise<Record<string, FlowSummary>> {
    return allLive();
  }
  @Get("/:id/live")
  public async live(@Param("id") id: string, @QueryParam("hours") hours: string): Promise<FlowLive> {
    return liveOf(id, hours);
  }

  /** What came back for the last messages that a step sent. Kept for a day. */
  @Get("/:id/answers")
  public async answers(@Param("id") id: string, @QueryParam("step") step: string): Promise<FlowAnswer[]> {
    return answersOf(id, step);
  }

  /** What the steps wrote down, or one of them. Kept for a day. */
  @Get("/:id/log")
  public async log(@Param("id") id: string, @QueryParam("step") step: string): Promise<FlowLogLine[]> {
    return logOf(id, step);
  }

  /** What didn't arrive, or stopped at a step. The newest first. */
  @Get("/lost")
  public async lost(
    @QueryParam("flow") flow: string,
    @QueryParam("step") step: string,
    @QueryParam("before") before: string,
  ): Promise<{ lost: FlowLost[]; more: boolean }> {
    return lostOnes({ flow, step, before });
  }
  @Post("/again")
  public async again(@Body() body: unknown): Promise<Again> {
    return again(body);
  }
  @Post("/drop")
  public async drop(@Body() body: unknown): Promise<{ count: number }> {
    return drop(body);
  }

  @Post("/:id/past/count")
  public async countPast(@Param("id") id: string, @Body() body: unknown) {
    return countPast(id, body);
  }
  @Post("/:id/past/stop")
  public async stopPast(@Param("id") id: string, @Body() body: { past?: string }) {
    return stopPast(id, body?.past);
  }
  @Post("/:id/past")
  public async past(@Param("id") id: string, @Body() body: unknown) {
    return sendPast(id, body);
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
