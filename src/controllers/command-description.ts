import { EllipsiesExtends } from "@similie/ellipsies";
import { CommandDescription } from "../models";
import { checkCommandDescription } from "../services/check";
import { CheckedController } from "./checked";

@EllipsiesExtends("commanddescriptions")
export default class CommandDescriptionController extends CheckedController<CommandDescription> {
  public constructor() {
    super(CommandDescription);
  }
  protected override check(values: Partial<CommandDescription>, ids?: string[]) {
    return checkCommandDescription(values, ids);
  }
}
