import {
  EllipsiesController,
  EllipsiesExtends,
  Body,
  UseBefore,
  IModelSeekValues,
  IModelUpdateValues,
} from "@similie/ellipsies";
import { Forwarder, ForwarderTemplate, ForwardMap } from "src/models";
import { checkForwarder, checkTargets } from "src/services/check";

@EllipsiesExtends("forwarders")
export class ForwarderController extends EllipsiesController<Forwarder> {
  public constructor() {
    super(Forwarder);
  }
  @UseBefore((req, res, next) => {
    if (res.locals.user && !req.body.creator) {
      req.body.creator = res.locals.user.uid;
    }
    next();
  })
  public override async create(@Body() body: any) {
    const checked: Partial<Forwarder>[] = [];
    for (const values of [body].flat()) checked.push(await checkForwarder(values));
    return super.create((Array.isArray(body) ? checked : checked[0]) as any);
  }
  public override async seek(body: IModelSeekValues<Forwarder>) {
    const initialValues = (await checkForwarder(body?.initialValues as Partial<Forwarder>)) as any;
    return super.seek({ ...body, initialValues });
  }
  public override async update(body: IModelUpdateValues<Forwarder>) {
    const update = (await checkForwarder(body?.update as Partial<Forwarder>, true)) as any;
    return super.update({ ...body, update });
  }
  public override async updateOne(id: number, body: Partial<Forwarder>) {
    return super.updateOne(id, await checkForwarder(body, true));
  }
}

@EllipsiesExtends("forwardmaps")
export class ForwardMapController extends EllipsiesController<ForwardMap> {
  public constructor() {
    super(ForwardMap);
  }
}

@EllipsiesExtends("forwardtemplates")
export class ForwardTemplateController extends EllipsiesController<ForwarderTemplate> {
  public constructor() {
    super(ForwarderTemplate);
  }
  @UseBefore((req, res, next) => {
    if (res.locals.user && !req.body.owner) {
      req.body.owner = res.locals.user.uid;
    }
    next();
  })
  public override async create(@Body() value: Partial<ForwarderTemplate>) {
    for (const { targets } of [value].flat()) checkTargets(targets);
    return super.create(value);
  }
  public override async seek(body: IModelSeekValues<ForwarderTemplate>) {
    checkTargets(body?.initialValues?.targets);
    return super.seek(body);
  }
  public override async update(body: IModelUpdateValues<ForwarderTemplate>) {
    checkTargets(body?.update?.targets);
    return super.update(body);
  }
  public override async updateOne(id: number, body: Partial<ForwarderTemplate>) {
    checkTargets(body?.targets);
    return super.updateOne(id, body);
  }
}
