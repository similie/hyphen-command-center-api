import { EllipsiesExtends } from "@similie/ellipsies";
import { Highlight } from "../models";
import { checkHighlight } from "../services/check";
import { CheckedController } from "./checked";

@EllipsiesExtends("highlights")
export default class HighlightController extends CheckedController<Highlight> {
  public constructor() {
    super(Highlight);
  }
  protected override check(values: Partial<Highlight>, ids?: string[]) {
    return checkHighlight(values, ids);
  }
}
