import {
  type DataSource,
  DataSourceRegistry,
  type EntityManager,
  NotFoundError,
} from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import {
  Device,
  DeviceSensor,
  DeviceSensorSetting,
  DeviceVisit,
  IdentityCertificates,
} from "../models";
import { FROM_PROFILE } from "../models/device-sensor-setting";
import {
  DeviceConfigActionType,
  type VisitChange,
  type VisitOffset,
} from "../models/types";
import { checkOverrides, conflict, isId, refuse } from "./check";
import { checkVisit } from "./check-visit";
import { describe } from "./commands";
import { apnSetOnTheSpot } from "./firmware/settings";
import { pairingKey } from "./pairing-key";

/** What the phone app needs next to a device, and what it brings back. */

const database = (): DataSource => DataSourceRegistry.getInstance().dataSource;

// ---------- pairing
/** One for each device whose private key is here. That key itself never leaves. */
export const pairingKeys = async () => {
  const [devices, certificates] = await Promise.all([
    Device.find({ select: { id: true, identity: true } }),
    IdentityCertificates.find({ select: { identity: true, key: true } }),
  ]);
  const private_ = new Map(certificates.map(({ identity, key }) => [identity, key]));
  return devices.flatMap(({ id, identity }) => {
    const key = pairingKey(private_.get(identity) ?? "", identity);
    return key ? [{ device: id as string, key }] : [];
  });
};

// ---------- reading
const shown = ({
  id, device, person, personName, startedAt, endedAt, note, checks, changes, createdAt,
}: DeviceVisit) => ({
  id, device, person, personName, startedAt, endedAt, note: note ?? null, checks, changes, sentAt: createdAt,
});
export type ShownVisit = ReturnType<typeof shown>;

export const recentVisits = async ({
  device,
}: Record<string, unknown>): Promise<ShownVisit[]> => {
  if (device !== undefined) {
    if (!isId(device)) return refuse("That isn't an id");
    const all = await DeviceVisit.find({ where: { device }, order: { endedAt: "DESC" }, take: 50 });
    return all.map(shown);
  }
  const last = await DeviceVisit.createQueryBuilder("visit")
    .distinctOn(["visit.device"])
    .orderBy("visit.device")
    .addOrderBy("visit.endedAt", "DESC")
    .getMany();
  return last.map(shown);
};

// ---------- recording
/** Saves it only when nobody changed it since the phone last knew it. */
const saveOffset = async (
  db: EntityManager,
  device: Device,
  { key, parameter, from, to }: VisitOffset,
) => {
  const here = { device: device.id as string, key };
  const row = key === FROM_PROFILE ? null : await db.findOneBy(DeviceSensor, here);
  const source = row?.sensor ?? (key === FROM_PROFILE ? device.profile : undefined);
  if (!source) return { saved: false };
  const current = await db.findOne(DeviceSensorSetting, {
    where: here,
    lock: { mode: "pessimistic_write" },
  });
  const own = current?.overrides[parameter];
  if ((own?.offset ?? null) !== from) {
    return { saved: false, ...(own?.offset !== undefined && { now: own.offset }) };
  }
  let overrides;
  try {
    overrides = await checkOverrides(
      { ...current?.overrides, [parameter]: { ...own, offset: to } },
      row ? "sensor" : "profile",
      source,
    );
  } catch {
    // The highlight is gone. The visit still says what was set.
    return { saved: false };
  }
  await db.save(db.create(DeviceSensorSetting, { ...(current ?? here), overrides }));
  return { saved: true };
};

const finish = async (db: EntityManager, device: Device, change: VisitChange) => {
  if (change.kind === "offset") return { ...change, ...(await saveOffset(db, device, change)) };
  const known = await describe(DeviceConfigActionType.FUNCTION, change.name, device.profile as string);
  const { value: _value, ...rest } = change;
  return known?.input.secret ? rest : change;
};

/** The same visit can come more than once, because a phone may miss the answer. */
export const recordVisit = async (
  body: unknown,
  person: { uid: string; name: string },
): Promise<ShownVisit> => {
  const visit = checkVisit(body);
  const id = visit.id as UUID;
  const now = new Date();
  const fresh = await database().transaction(async (db) => {
    const device = await db.findOneBy(Device, { id: visit.device as UUID });
    if (!device) throw new NotFoundError("This device was removed from Command Center");
    const { raw } = await db
      .createQueryBuilder()
      .insert()
      .into(DeviceVisit)
      .values({
        ...visit,
        id,
        changes: [],
        person: person.uid,
        personName: person.name,
        createdAt: now,
        updatedAt: now,
      })
      .orIgnore()
      .returning("id")
      .execute();
    if (!raw.length) return;
    // One after another, because two can be about the same sensor.
    const changes: VisitChange[] = [];
    for (const change of visit.changes) changes.push(await finish(db, device, change));
    await db.update(DeviceVisit, { id }, { changes });
    return device;
  });
  if (fresh) {
    await apnSetOnTheSpot(fresh, visit, person).catch((error) =>
      console.error("The APN of a visit was not kept:", error.message),
    );
  }
  const kept = await DeviceVisit.findOneBy({ id });
  if (!kept || kept.person !== person.uid) return conflict("Somebody else sent this visit");
  return shown(kept);
};
