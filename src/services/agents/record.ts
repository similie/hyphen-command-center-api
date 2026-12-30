import { type DataSource, DataSourceRegistry, In, LessThan } from "@similie/ellipsies";
import { AgentCall, Device, DeviceConfig } from "../../models";
import { isId, refuse } from "../check";
import type { Call } from "./tools";
import type { Agent } from "./who";

/** What each connection asked for, so that somebody can look back. */

const DAYS = 90;
const PAGE = 50;

export const record = async (
  agent: Agent,
  tool: string,
  asked: Record<string, unknown>,
  { order }: Call,
  { problem, started }: { problem?: string; started: number },
) => {
  // A value can be a password. What was really sent is in the order.
  const { value: _value, ...rest } = asked;
  try {
    await AgentCall.create({
      agent: agent.id as any,
      person: agent.person.uid as any,
      tool,
      asked: rest as any,
      order: order as any,
      problem,
      took: Date.now() - started,
    }).save();
  } catch (error) {
    console.error("A call of an agent wasn't recorded:", (error as Error).message);
  }
};

export type RecordedCall = Pick<AgentCall, "tool" | "asked" | "problem" | "took"> & {
  id: string;
  createdAt: Date;
  order?: DeviceConfig;
  device?: { id: string; name: string };
};

/** The newest first. `person` for whoever only sees their own. */
export const recordOf = async (agent: string, { before, person }: { before?: string; person?: string }) => {
  if (!isId(agent)) refuse("There is no such agent");
  if (before !== undefined && Number.isNaN(Date.parse(before))) refuse('"before" is a moment');
  const found = await AgentCall.find({
    where: {
      agent: agent as any,
      ...(person && { person: person as any }),
      ...(before && { createdAt: LessThan(new Date(before)) as any }),
    },
    order: { createdAt: "DESC" } as any,
    take: PAGE + 1,
  });
  const calls = found.slice(0, PAGE);
  const ids = calls.flatMap(({ order }) => order ?? []);
  const orders = ids.length ? await DeviceConfig.findBy({ id: In(ids) as any }) : [];
  // A question names its device as the agent wrote it, which is mostly the identity.
  const named = calls.flatMap(({ asked }) => (typeof asked?.device === "string" ? asked.device.trim() : []));
  const identities = [...new Set([...named, ...orders.map(({ identity }) => identity)])];
  const devices = identities.length ? await Device.findBy({ identity: In(identities) }) : [];
  return {
    calls: calls.map(({ id, createdAt, tool, asked, problem, took, order: given }: any): RecordedCall => {
      const order = orders.find((one) => one.id === given);
      const identity = order?.identity ?? asked?.device?.trim?.();
      const device = devices.find((one) => one.identity === identity);
      return {
        id,
        createdAt,
        tool,
        asked,
        problem,
        took,
        ...(order && { order }),
        ...(device && { device: { id: device.id as string, name: device.name } }),
      };
    }),
    more: found.length > PAGE,
  };
};

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;
export const forgetCalls = async () => {
  for (let gone = 1; gone; ) {
    [, gone] = await database().query(
      `DELETE FROM "agent_call" WHERE "id" IN (
         SELECT "id" FROM "agent_call" WHERE "created_at" < now() - make_interval(days => $1) LIMIT 5000)`,
      [DAYS],
    );
  }
};
