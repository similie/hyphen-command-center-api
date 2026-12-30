import { Column, EllipsiesBaseModelUUID, Entity, Index } from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";

/** What holds for every agent of this install. There is one row at the most. */
@Entity("agent_rules", { schema: "public" })
export class AgentRules extends EllipsiesBaseModelUUID {
  /** Off until an admin allows it: then what an agent does can reach a device. */
  @Column("boolean", { name: "control", default: false })
  public control: boolean;

  /** Nobody gets an answer, until an admin lets them in again. */
  @Column("boolean", { name: "stopped", default: false })
  public stopped: boolean;

  /** To devices, for each connection in a minute. */
  @Column("integer", { name: "orders", default: 10 })
  public orders: number;

  @Column("integer", { name: "looks", default: 60 })
  public looks: number;
}

/** What an agent asked for. Not what it was told, and never the value of a function. */
@Entity("agent_call", { schema: "public" })
@Index("agent_call_time", ["agent", "createdAt"])
export class AgentCall extends EllipsiesBaseModelUUID {
  /** Its connection, in Command Center. */
  @Column("uuid", { name: "agent" })
  public agent: UUID;

  /** For whom it acts. */
  @Column("uuid", { name: "person" })
  public person: UUID;

  @Column("varchar", { name: "tool" })
  public tool: string;

  @Column("jsonb", { name: "asked", default: () => "'{}'" })
  public asked: Record<string, unknown>;

  /** Why it wasn't done, as the agent was told. */
  @Column("text", { name: "problem", nullable: true })
  public problem?: string | null;

  /** The DeviceConfig that it gave. */
  @Column("uuid", { name: "order", nullable: true })
  public order?: UUID | null;

  /** In milliseconds. */
  @Column("integer", { name: "took" })
  public took: number;
}
