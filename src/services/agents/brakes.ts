import { AgentRules } from "../../models";
import { onlyKnown, refuse } from "../check";
import { keepBack } from "../commands";
import { isObject } from "../objects";
import { ONLY, type Rules, rulesNow } from "./rules";

/** The most that an admin can choose, for each connection in a minute. */
const MOST = { orders: 100, looks: 600 };

const check = (values: unknown): Partial<Rules> => {
  if (!isObject(values) || !Object.keys(values).length) return refuse("There is nothing to change");
  onlyKnown(values, ["control", "stopped", "orders", "looks"], "What holds for agents");
  for (const [key, value] of Object.entries(values)) {
    if (key === "control" || key === "stopped") {
      if (typeof value !== "boolean") refuse(`"${key}" is true or false`);
      continue;
    }
    const most = MOST[key as keyof typeof MOST];
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > most) {
      refuse(`"${key}" is a whole number from 1 to ${most}`);
    }
  }
  return values;
};

export const changeRules = async (asked: unknown): Promise<Rules> => {
  const values = check(asked);
  const now = new Date();
  // Two admins can be the first at the same moment.
  await AgentRules.createQueryBuilder()
    .insert()
    .values({ id: ONLY, createdAt: now, updatedAt: now } as object)
    .orIgnore()
    .execute();
  await AgentRules.update({ id: ONLY }, values);
  if (values.stopped || values.control === false) await keepBack();
  return rulesNow();
};
