import {
  ControllerFunctionNames as Fn,
  In,
  QueryAgent,
  RC,
  type ExpressRequest,
} from "@similie/ellipsies";
import { CheckedController } from "../controllers/checked";
import type { Device } from "../models";
import { isId, isObject, refuse } from "../services/check";

/** Does this part of a filter leave anything out? An empty one is dropped. */
const says = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.length > 0 && value.every(says);
  if (isObject(value)) {
    const parts = Object.values(value);
    return parts.length > 0 && parts.every((part) => part !== "" && says(part));
  }
  return value !== undefined && value !== null;
};
/** What is next to "or" is one more alternative, so each has to choose. */
const choosesSome = (where: unknown): boolean => {
  if (!isObject(where)) return false;
  const { or = [], ...rest } = where;
  const others = Object.values(rest);
  if (!Array.isArray(or) || !(or.length + others.length)) return false;
  return (!others.length || others.some(says)) && or.every(choosesSome);
};

const modelOf = (controller: Function) =>
  (RC.getFromContainer(controller) as { target: typeof Device }).target;

/** Saving a new record with the id of another would write over that one. */
const checkNewIds = async (controller: Function, values: unknown) => {
  // Those leave the id out themselves.
  if (controller.prototype instanceof CheckedController) return;
  const ids = [values]
    .flat()
    .map((value) => (value as { id?: unknown } | undefined)?.id)
    .filter((id) => id !== undefined && id !== null);
  if (!ids.length) return;
  if (!ids.every(isId)) refuse("This can't be an id");
  if (await modelOf(controller).existsBy({ id: In(ids as string[]) as any })) {
    refuse("There is one with this id already");
  }
};

/** The library answers first and reads later, and can't take back a mistake then. */
const checkBatch = async (controller: Function, req: ExpressRequest) => {
  if (!/^[1-9]\d{0,3}$/.test(req.params.limiter)) {
    refuse("The size of a batch is a whole number from 1 to 9999");
  }
  if (!Object.keys(req.query).length) return;
  try {
    const query = await QueryAgent.validateQuery<Device>(req);
    await new QueryAgent<Device>(modelOf(controller), { ...query, limit: 1 }).getObjects();
  } catch {
    refuse("This filter or order doesn't work here");
  }
};

/** What the generated routes need to be told, whichever resource it is. */
export const checkRequest = async (
  controller: Function,
  method: string,
  req: ExpressRequest,
) => {
  const { body } = req;
  switch (method) {
    case Fn.UPDATE:
      return choosesSome(body?.query) || refuse("Say which ones to change");
    case Fn.DESTROY:
      return choosesSome(body) || refuse("Say which ones to delete");
    case Fn.CREATE:
      return checkNewIds(controller, body);
    case Fn.SEEK:
      return checkNewIds(controller, body?.initialValues);
    case Fn.STREAM_BATCH:
      return checkBatch(controller, req);
  }
};
