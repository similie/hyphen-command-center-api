import { EllipsiesExtends, In } from "@similie/ellipsies";
import { Device, Site } from "../models";
import { ParameterValueOwnerBy } from "../models/types";
import { checkNoForwarders, checkSite } from "../services/check";
import { checkNoFlowsFrom } from "../services/flows/manage";
import { CheckedController } from "./checked";

@EllipsiesExtends("sites")
export default class SiteController extends CheckedController<Site> {
  public constructor() {
    super(Site);
  }
  protected override async check(values: Partial<Site>, ids?: string[]) {
    return checkSite(values, !ids);
  }
  /** The database takes the devices out of the site and keeps them. */
  protected override async onRemoval(ids: string[]) {
    await checkNoForwarders(ParameterValueOwnerBy.SITE, ids);
    await checkNoFlowsFrom("site", ids);
    const devices = await Device.findBy({ site: In(ids) });
    return () => Device.forget(devices);
  }
}
