import {
  Column,
  EllipsiesBaseModelUUID,
  Entity,
  ForeignKey,
} from "@similie/ellipsies";
import type { CommandInput, CommandRefusal, ForAgents } from "./types";

/**
 * What a function or variable of a device does, and what its answers mean.
 * People set these up. Without one, an answer is shown as it came.
 */
@Entity("command_description", { schema: "public" })
export default class CommandDescription extends EllipsiesBaseModelUUID {
  /** "Function" or "Variable". */
  @Column("varchar", { name: "type" })
  public type: string;

  /** As the device registers it. "level*" is every name that starts so. */
  @Column("varchar", { name: "name" })
  public name: string;

  /** Only for devices with this profile. Empty is for all of them. */
  @ForeignKey("DeviceProfile", {
    onDelete: "CASCADE",
    name: "command_description_profile",
  })
  @Column("uuid", { name: "profile", nullable: true })
  public profile?: string | null;

  @Column("text", { name: "description", nullable: true })
  public description?: string | null;

  @Column("jsonb", { name: "input", default: () => "'{}'" })
  public input: Partial<CommandInput>;

  @Column("jsonb", { name: "refusals", default: () => "'[]'" })
  public refusals: CommandRefusal[];

  /** Doing it twice is the same as doing it once. */
  @Column("boolean", { name: "repeat", default: false })
  public repeat: boolean;

  /** What to say before it is sent, when it can't be undone. */
  @Column("text", { name: "confirm", nullable: true })
  public confirm?: string | null;

  /** False when another page takes care of it. */
  @Column("boolean", { name: "listed", default: true })
  public listed: boolean;

  /** Whether agents may use it. Until somebody decides, a person has to approve. */
  @Column("varchar", { name: "agents", default: "ask" })
  public agents: ForAgents;
}
