import {
  DataSourceRegistry,
  NotAcceptableError,
  type EntityManager,
} from "@similie/ellipsies";
import type { UUID } from "@similie/hyphen-command-server-types";
import {
  Device,
  DeviceConfig,
  DeviceProfile,
  DeviceRegistration,
  DeviceSensorSetting,
} from "../models";
import { DeviceSensor, Sensor } from "../models/sensor";
import { DeviceConfigEnum, SensorType } from "../models/types";
import { conflict, isId, refuse } from "./check";
import { cancelCommand, giveCommand } from "./commands";

/**
 * Which sensors a device has. The functions below are the ones of HyphenOS. A
 * device that registers without them is never sent one: then the list here is
 * only what people wrote down.
 */
const ADD = "addDevice";
const REMOVE = "removeDevice";
const LIST = "showDevices";

type OnDevice = Sensor & { relation: DeviceSensor };

const deviceById = async (id: unknown) => {
  const device = isId(id) ? await Device.findOneBy({ id: id as UUID }) : null;
  if (!device) throw new NotAcceptableError("Device not found");
  return device;
};

/** Until a device has registered, nobody knows, so the command waits for it. */
const offers = async ({ identity }: Device, name: string) => {
  const [registration] = await DeviceRegistration.find({
    where: { identity },
    order: { createdAt: "DESC" },
    take: 1,
  });
  return !registration || ((registration.functions ?? []) as unknown[]).includes(name);
};

// ---------- the key: "name", "name:pin", or "name:address:pin" on SDI-12
const isBus = ({ sensorType }: Sensor) => sensorType === SensorType.SDI_12;
const parts = ({ relation }: OnDevice) => relation.key.split(":").slice(1);
const pinOf = (sensor: OnDevice) => parts(sensor)[isBus(sensor) ? 1 : 0];

const freeAddress = (current: OnDevice[]) => {
  const used = current.filter(isBus).map((sensor) => Number(parts(sensor)[0] || 0));
  let address = 0;
  while (used.includes(address)) address++;
  return String(address);
};

const freePin = (sensor: Sensor, current: OnDevice[], asked?: string) => {
  const pins = (sensor.pins ?? []).filter(Boolean);
  if (!pins.length) return asked ? refuse(`${sensor.name} doesn't use a pin`) : undefined;
  if (asked !== undefined && !pins.includes(asked)) {
    refuse(`${sensor.name} can use these pins: ${pins.join(", ")}`);
  }
  // Sensors on one SDI-12 wire share a pin. Everything else has its own.
  const used = current
    .filter((other) => !(isBus(sensor) && isBus(other)))
    .map(pinOf);
  const free = (asked === undefined ? pins : [asked]).find((pin) => !used.includes(pin));
  return (
    free ??
    conflict(
      asked === undefined
        ? `Every pin that ${sensor.name} can use is taken: ${pins.join(", ")}`
        : `Pin ${asked} is taken`,
    )
  );
};

const checkRoom = async (device: Device, sensor: Sensor, current: OnDevice[]) => {
  const profile = device.profile
    ? await DeviceProfile.findOneBy({ id: device.profile as UUID })
    : null;
  const most = profile?.sensorLimit;
  if (most && current.length >= most) {
    conflict(`This device already has the most it can hold, ${most}`);
  }
  const same = current.filter(({ id }) => id === sensor.id).length;
  if (sensor.max > 0 && same >= sensor.max) {
    conflict(`A device can have ${sensor.max} of ${sensor.name} at most`);
  }
};

const place = async (db: EntityManager, device: Device, sensor: Sensor, pin?: string) => {
  // One at a time, or two people get the same pin.
  await db.query(`SELECT 1 FROM "device" WHERE "id" = $1 FOR UPDATE`, [device.id]);
  const current = await DeviceSensor.queryForDevice(device);
  await checkRoom(device, sensor, current);
  const key = [
    sensor.identity,
    isBus(sensor) ? freeAddress(current) : undefined,
    freePin(sensor, current, pin),
  ]
    .filter((part) => part !== undefined)
    .join(":");
  if (current.some(({ relation }) => relation.key === key)) {
    conflict(`${sensor.name} is on this device already`);
  }
  return db.save(DeviceSensor.create({ device: device.id, sensor: sensor.id, key }));
};

export const addSensor = async (
  { deviceId, identity, pin }: { deviceId: string; identity: string; pin?: string },
  user?: UUID,
) => {
  const device = await deviceById(deviceId);
  const found = typeof identity === "string" ? await Sensor.findOneBy({ identity }) : null;
  if (!found) throw new NotAcceptableError("Sensor not found");
  if (pin !== undefined && typeof pin !== "string") refuse("The pin must be a text");
  const sensor = await DataSourceRegistry.getInstance().dataSource.transaction((db) =>
    place(db, device, found, pin || undefined),
  );
  const command = (await offers(device, ADD))
    ? await giveCommand({
        identity: device.identity,
        actionName: ADD,
        data: sensor.key,
        user,
        noNullify: true,
      })
    : null;
  return { device, sensor, command };
};

const takeOff = async (device: Pick<Device, "id">, key: string) => {
  await DeviceSensor.delete({ device: device.id, key });
  await DeviceSensorSetting.delete({ device: device.id, key });
};

/** Commands to add this sensor that the device hasn't answered. */
const comingAs = (identity: string) =>
  DeviceConfig.findBy({
    identity,
    actionName: ADD,
    state: DeviceConfigEnum.WAITING,
  });

export const removeSensor = async (
  {
    deviceId,
    sensorKey,
    listOnly,
  }: { deviceId: string; sensorKey: string; listOnly?: boolean },
  user?: UUID,
) => {
  const device = await deviceById(deviceId);
  const sensor =
    typeof sensorKey === "string"
      ? await DeviceSensor.findOneBy({ device: device.id, key: sensorKey })
      : null;
  if (!sensor) throw new NotAcceptableError("Sensor not found on device");

  const coming = (await comingAs(device.identity)).filter(({ data }) => data === sensorKey);
  for (const { id } of coming) await cancelCommand(id as string);
  const neverLeft = coming.length > 0 && coming.every(({ sentCount }) => !sentCount);

  if (listOnly === true || neverLeft || !(await offers(device, REMOVE))) {
    await takeOff(device, sensorKey);
    return { device, sensor, command: null, removed: true };
  }
  const command = await giveCommand({
    identity: device.identity,
    actionName: REMOVE,
    data: sensorKey,
    user,
    noNullify: true,
  });
  return { device, sensor, command, removed: false };
};

export const askForSensors = async (deviceId: string, user?: UUID) => {
  const device = await deviceById(deviceId);
  if (!(await offers(device, LIST))) conflict("This device can't send its list of sensors");
  const command = await giveCommand({
    identity: device.identity,
    actionName: LIST,
    user,
    noNullify: true,
  });
  return { ...device, command };
};

/** Returns true when the list of sensors changed. */
export const sensorAnswered = async (command: DeviceConfig, device: Device) => {
  const { actionName, state, data, meta } = command;
  // Without a description, an answer could just as well be a refusal.
  if (state !== DeviceConfigEnum.RESOLVED || !meta.described || !data) return false;
  if (actionName === REMOVE) {
    await takeOff(device, data);
    return true;
  }
  return actionName === ADD && !!(await DeviceSensor.applyDeviceSync(data, device));
};

/** The device knows best, except about a sensor that is still on its way. */
export const takeOverSensors = async (message: string, device: Device) => {
  const { payload } = JSON.parse(message) as { payload?: unknown };
  if (!payload || typeof payload !== "object") return null;
  const keys = Object.values(payload).filter(
    (key): key is string => typeof key === "string" && !!key,
  );
  const coming = (await comingAs(device.identity)).map(({ data }) => data);
  for (const row of await DeviceSensor.findBy({ device: device.id })) {
    if (![...keys, ...coming].includes(row.key)) await row.remove();
  }
  for (const key of keys) await DeviceSensor.applyDeviceSync(key, device);
  return DeviceSensor.findBy({ device: device.id });
};
