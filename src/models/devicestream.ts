import {
  Entity,
  Column,
  EllipsiesBaseModelUUID,
  MoreThanOrEqual,
  QueryAgent,
  DataSourceRegistry,
  Index,
} from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";
import { randomUUID } from "node:crypto";
import { eventOf, keepWithEvent } from "../services/events";
import { COUNT_WEEKS } from "../services/week-count";
import { Device } from "./device";

type WeekStreamCount = {
  week_start_date: string;
  week_label: string;
  date: string;
  weekday_name: string;
  stream_count: number;
};
const SHARED_FOR = 60_000;

@Entity("device_streams", { schema: "public" })
@Index("device_streams_device_time", ["device", "createdAt"])
export default class DeviceStreams extends EllipsiesBaseModelUUID {
  @Column("varchar", {
    name: "device",
  })
  public device: string;
  @Column("varchar", {
    name: "topic",
  })
  public topic: string;
  @Column("bytea", {
    name: "payload",
  })
  public payload: Buffer;

  private static counting?: { until: number; days: Promise<WeekStreamCount[]> };

  /**
   * How many messages came in on each day of this week and the three before.
   * Every open page asks for it every few minutes, so they share one answer.
   */
  public static getWeeklyStreamCount(): Promise<WeekStreamCount[]> {
    const now = Date.now();
    if (!this.counting || this.counting.until < now) {
      const days: Promise<WeekStreamCount[]> =
        DataSourceRegistry.getInstance().dataSource.query(COUNT_WEEKS);
      this.counting = { until: now + SHARED_FOR, days };
      days.catch(() => (this.counting = undefined));
    }
    return this.counting.days;
  }

  public static async logStream(
    identity: string,
    topic: string,
    payload: string | Buffer,
    /** False for a message to the device, which says nothing about it. */
    fromDevice = true,
    id: string = randomUUID(),
    /** The id of the device, for those who listen to what happens. */
    device?: string,
  ) {
    if (fromDevice) {
      const agent = new QueryAgent<Device>(Device, { where: { identity } });
      await agent.updateByQuery({ lastTouched: new Date() });
    }
    const stream = new DeviceStreams();
    stream.id = id as DeviceStreams["id"];
    stream.device = identity;
    stream.topic = topic;
    stream.payload = Buffer.from(payload); // payload could already be a Buffer
    const kind = fromDevice && device && eventOf(topic);
    if (!kind) return stream.save();
    stream.createdAt = stream.updatedAt = new Date();
    await keepWithEvent(kind, device, { ...stream, id });
    return stream;
  }

  public static deviceCacheId(identity: string) {
    return `device_streams:online:${identity}`;
  }

  public static async lastOnline(identity: string) {
    const since = new Date(new Date().getTime() - 15 * 60 * 1000);
    console.log("Checking online status for", identity, "since", {
      device: identity,
      createdAt: { ">=": since },
    });
    const stream = await DeviceStreams.findOne({
      where: { device: identity, createdAt: MoreThanOrEqual(since) },
      order: { createdAt: "DESC" },
    });
    if (stream) {
      await RedisCache.set(DeviceStreams.deviceCacheId(identity), stream, 300); // Cache for 5 minutes
    }

    return stream ?? null;
  }
}
