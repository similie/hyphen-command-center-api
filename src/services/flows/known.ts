import { In } from "@similie/ellipsies";
import { Device, DeviceProfile, DeviceSensor, DeviceSensorSetting, Highlight, Site } from "../../models";
import type { FlowDocument } from "../../models/types";
import { elevationOf } from "../position";
import { mentioned } from "./document";
import { meaningOf } from "./meaning";
import type { Around, Tools } from "./run";

/** What a flow knows besides the message itself. */

export const deviceAround = async (id: string | null | undefined): Promise<Around["device"]> => {
  const device = id ? await Device.findOneBy({ id: id as any }) : null;
  if (!device) return null;
  const { identity, name, lat, lng } = device;
  const [site, profile] = await Promise.all([
    device.site ? Site.findOneBy({ id: device.site as any }) : null,
    device.profile ? DeviceProfile.findOneBy({ id: device.profile as any }) : null,
  ]);
  return {
    id,
    identity,
    name,
    lat,
    lng,
    elevation: elevationOf(device),
    site: site && { id: site.id, name: site.name, timezone: site.timezone },
    profile: profile && { id: profile.id, name: profile.name },
  };
};

export const receivedAround = (topic: string | null | undefined, at: Date | null | undefined): Around["received"] =>
  topic ? { topic, at: at?.toISOString(), maintenance: topic.includes("/Post/Maintain") } : null;

/** The highlights of the flow, as this device has them in the message it sent. */
export const meaningsIn = async (
  document: FlowDocument,
  device: Around["device"],
  message: unknown,
): Promise<Tools["meaning"]> => {
  const ids = mentioned(document).highlights;
  if (!ids.length || !device) return () => [];
  const mine = { device: device.id as string };
  const [highlights, sensors, settings] = await Promise.all([
    Highlight.findBy({ id: In(ids) as any }),
    DeviceSensor.find({ where: mine, order: { key: "ASC" } }),
    DeviceSensorSetting.findBy(mine),
  ]);
  const known = {
    profile: (device.profile as { id: string } | null)?.id,
    sensors: sensors.map(({ key, sensor }) => ({ key, sensor: sensor as string })),
    settings,
  };
  const all = new Map(highlights.map((one) => [one.id as string, meaningOf(one, known, message)]));
  return (id: string) => all.get(id) ?? [];
};
