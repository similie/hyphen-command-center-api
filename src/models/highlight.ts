import { Column, EllipsiesBaseModelUUID, Entity } from "@similie/ellipsies";
import type { HighlightDisplay, HighlightSource, OverTime } from "./types";

/**
 * Something a fleet measures, such as "Temperature", and where it comes from.
 * People set these up. A value that no highlight points at is stored and
 * forwarded as always, but it has no meaning here.
 */
@Entity("highlight", { schema: "public" })
export default class Highlight extends EllipsiesBaseModelUUID {
  @Column("varchar", { name: "name", unique: true })
  public name: string;

  @Column("varchar", { name: "unit", default: "" })
  public unit: string;

  @Column("integer", { name: "decimals", default: 1 })
  public decimals: number;

  @Column("varchar", { name: "show", default: "line" })
  public show: HighlightDisplay;

  /** What to make of it for a longer time: how high it was, or how much came together. */
  @Column("varchar", { name: "over_time", default: "average" })
  public overTime: OverTime;

  /** The first highlight a device has is its main reading. */
  @Column("integer", { name: "position", default: 0 })
  public position: number;

  /** Offered on the map, estimated between the devices that measure it. */
  @Column("boolean", { name: "on_map", default: false })
  public onMap: boolean;

  @Column("jsonb", { name: "sources", default: () => "'[]'" })
  public sources: HighlightSource[];
}
