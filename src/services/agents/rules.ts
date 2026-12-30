import { AgentRules } from "../../models";

/** What holds for every agent, whoever connected it. */
export type Rules = Pick<AgentRules, "control" | "stopped" | "orders" | "looks">;

export const ONLY = "00000000-0000-4000-8000-000000000001";
const UNTIL_CHANGED: Rules = { control: false, stopped: false, orders: 10, looks: 60 };

export const rulesNow = async (): Promise<Rules> => {
  const { control, stopped, orders, looks } =
    (await AgentRules.findOneBy({ id: ONLY })) ?? UNTIL_CHANGED;
  return { control, stopped, orders, looks };
};

/** Asked again just before an order leaves. */
export const reachDevices = async () => {
  const { control, stopped } = await rulesNow();
  return control && !stopped;
};
