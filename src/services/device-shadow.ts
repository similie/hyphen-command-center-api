import {
  Device,
  DeviceRegistration,
  DeviceSensor,
  DeviceStream,
  Forwarder,
  Heartbeat,
} from "src/models";
// import { JobValue, jQueue, QueueManager } from "./queue";
import { RedisCache } from "@similie/hyphen-command-server-types";
import {
  generateUniqueUUID,
  UUID,
  JobValue,
  jQueue,
  QueueManager,
} from "@similie/hyphen-command-server-types";
import { MqttClientManager } from "src/mqtt";
import { QueryAgent } from "@similie/ellipsies";
import {
  ForwarderDeliverables,
  ForwarderTarget,
  ForwarderTargetKind,
  MsgCtx,
  ParameterValueOwnerBy,
} from "src/models/types";
import fetch, { RequestInit } from "node-fetch";
import { ForwarderService } from "./forwarder";
import { CertificateManager } from "./certificate-manager";
import { ServiceRunner } from "./runner";
import { withoutFirmwareKey } from "./firmware-key";
import { isId } from "./check";
import { dropBuild } from "./firmware/builds";
import { parse } from "./readings";
import {
  deviceSpoke,
  isFromUs,
  startCommands,
  takeAnswer,
  withoutSecretValue,
} from "./commands";
import { takeMessage } from "./flows/work";
import { takePosition } from "./position";
import { deviceSaid } from "./problems";
import { idOfReading } from "./repeated";
import { apnInUse, settingsTried } from "./firmware/settings";
import { sensorAnswered, takeOverSensors } from "./sensor";
export class DeviceShadowManager {
  private static _instance: DeviceShadowManager | undefined;
  private readonly QUEUE_CONNECTION_MESSAGE = "process-device-stream";
  private static readonly QUEUE_FORWARD_REQUEST = "process-device-forward";
  private static readonly QUEUE_FORWARD_ARTIFACTS =
    "process-device-forward-artifacts";
  private readonly QUEUE_DEVICE_SENSOR = "processed-device-sensor";
  private readonly OTA_TOPIC_PREFIX = "ota-ack-queue";
  private readonly _queue: jQueue;
  private readonly _sensorQueue: jQueue;
  private readonly _ackQueue: jQueue;
  private static _forwardQueue: jQueue;
  private static _forwardQueueArtifacts: jQueue;
  private constructor() {
    DeviceShadowManager._forwardQueue = QueueManager.get.queue(
      DeviceShadowManager.QUEUE_FORWARD_REQUEST,
    );
    DeviceShadowManager._forwardQueueArtifacts = QueueManager.get.queue(
      DeviceShadowManager.QUEUE_FORWARD_ARTIFACTS,
    );
    this._queue = QueueManager.get.queue(this.QUEUE_CONNECTION_MESSAGE);
    this._sensorQueue = QueueManager.get.queue(this.QUEUE_DEVICE_SENSOR);
    this._ackQueue = QueueManager.get.queue(this.OTA_TOPIC_PREFIX);
    QueueManager.get.worker(
      this.QUEUE_CONNECTION_MESSAGE,
      DeviceShadowManager.processDeviceStream,
      QueueManager.get.concurrentOpt(10),
    );

    this.forgetFinished().catch((e) =>
      console.error("Could not clear finished messages:", e.message),
    );

    startCommands();

    QueueManager.get.worker(
      DeviceShadowManager.QUEUE_FORWARD_REQUEST,
      DeviceShadowManager.processPayloadForwardMessage,
    );
  }
  static get get(): DeviceShadowManager {
    if (!this._instance) {
      this._instance = new DeviceShadowManager();
    }
    return this._instance;
  }

  /**
   * Older versions kept every message in Redis after it was dealt with. In
   * small steps, because Redis does nothing else during one.
   */
  private async forgetFinished() {
    const step = 1000;
    while ((await this._queue.clean(0, step, "completed")).length === step);
  }

  private isRegistrationTopic(deviceId: string, topic: string) {
    return topic.includes(`/Post/Register/${deviceId}`);
  }

  private isHeartbeatTopic(topic: string) {
    return topic.includes(`/Post/Heartbeat`);
  }

  private isConfigTimeTopic(topic: string) {
    return topic.includes(`/Config/Time`);
  }

  private isConfigTopic(topic: string) {
    return topic.includes(`/Config/`);
  }

  private isMaintenanceTopic(topic: string) {
    return topic.includes(`/Post/Maintain`);
  }

  private isOtaTopic(deviceId: string, topic: string) {
    return topic.includes(`/Config/OTA/ack/${deviceId}`);
  }

  private isDeliveryTopic(topic: string) {
    return topic.includes(`/Post/`);
  }

  private functionResultsTopic(deviceId: string) {
    return `/Post/Function/Result/${deviceId}`;
  }

  private variableResultsTopic(deviceId: string) {
    return `/Post/Variable/Result/${deviceId}`;
  }

  private deviceSyncTopic(topic: string) {
    return topic.includes(`/Get/Devices`);
  }

  private isVariableOrFunctionTopic(topic: string, deviceId: string) {
    return (
      topic.includes(this.functionResultsTopic(deviceId)) ||
      topic.includes(this.variableResultsTopic(deviceId))
    );
  }

  private async deviceFromIdentity(identity: string): Promise<Device | null> {
    let device = await RedisCache.get<Device>(Device.deviceCacheId(identity));
    if (device) {
      return device;
    }
    const agent = new QueryAgent<Device>(Device, {});
    device = await agent.findOneBy({ identity });
    // device = await Device.findOne({ where: { identity } });
    if (device) {
      await RedisCache.set(Device.deviceCacheId(identity), device, 86400); // Cache for 24 hours
    }
    return device || null;
  }

  private attemptToParseIdFromTopic(topic: string): string | null {
    const parts = topic.split("/");
    const topicMatch = topic.match(/[a-f0-9]{24,32}/i);
    for (const part of parts) {
      if (part.length >= 24 && part.length <= 32 && /^[a-f0-9]+$/i.test(part)) {
        return part;
      }
    }
    if (topicMatch) {
      return topicMatch[0];
    }
    return null;
  }

  private async pullDevice(message: string, topic: string) {
    try {
      const content = JSON.parse(message);
      const { device, id, date, stale = false } = content;
      const foundId = this.attemptToParseIdFromTopic(topic);
      if (!device && !id && !foundId) {
        return null;
      }
      const foundDevice = await this.deviceFromIdentity(
        device || id || foundId,
      );
      // our devices are cached, so we need to update the lastTouched field
      if (foundDevice && !isFromUs(topic)) {
        foundDevice.lastTouched =
          !stale && date && typeof date === "string"
            ? new Date(date)
            : new Date();
      }

      return foundDevice;
    } catch (error) {
      const foundDevice = await this.deviceFromIdentity(message);
      return foundDevice;
    }
  }

  private applyStream(
    topic: string,
    message: Buffer<ArrayBufferLike> | string,
    device: Device | null | undefined,
    id: string,
  ) {
    if (!device) {
      return;
    }
    DeviceStream.logStream(device.identity, topic, message, !isFromUs(topic), id, device.id as string)
      .then(() => {
        console.log(
          `Logged stream for device ${device?.identity} on topic ${topic}`,
        );
      })
      .catch((err) => {
        console.error("Error logging device stream:", err.message);
      });
  }

  private async saveHeartbeat(message: Buffer<ArrayBufferLike>) {
    // Implement the logic to save the heartbeat data
    try {
      const msgStr = message.toString();
      const payload = JSON.parse(msgStr) as Partial<Heartbeat>;
      const agent = new QueryAgent<Heartbeat>(Heartbeat, {});
      const hb = await agent.create(payload);
      return hb;
    } catch (e) {
      console.error("Error saving Heartbeat", (e as Error).message);
    }
    return null;
  }

  private async checkTopicForwarderForDevice(
    topic: string,
    message: Buffer<ArrayBufferLike>,
    device: Device,
  ) {
    // Implement the logic to check and forward the data to onward systems
  }

  private async checkTopicForDeviceConfig(
    topic: string,
    message: Buffer<ArrayBufferLike>,
    device: Device,
  ) {
    // Implement the logic to check to respond to config requests
  }

  private async checkTopicForDeviceForMaintenance(
    topic: string,
    message: Buffer<ArrayBufferLike>,
    device: Device,
  ) {
    // Implement the logic to check to respond to maintenance requests
  }

  public async processOtaUpdate(
    message: Buffer<ArrayBufferLike>,
    device: Device,
  ) {
    this._ackQueue.add(this.OTA_TOPIC_PREFIX, { message, device });
    const { status, build } = Object(parse(message));
    // It runs its own build now, and nobody needs the file with its private key any more.
    if (status === "complete" && isId(build)) {
      await dropBuild(build, device.identity).catch((error) =>
        console.error("A build was not removed:", error.message),
      );
    }
  }

  private async createRegistrationEntry(message: Buffer<ArrayBufferLike>) {
    try {
      const msgStr = message.toString();
      const payload = JSON.parse(msgStr) as Partial<
        DeviceRegistration & { id?: UUID }
      >;
      const agent = new QueryAgent<DeviceRegistration>(DeviceRegistration, {});
      payload.identity = payload.id;
      delete payload.id;
      if (!payload.identity) {
        throw new Error("No identity provided in registration payload");
      }
      return await agent.create(payload);
    } catch (e) {
      console.error("Error saving DeviceRegistration", (e as Error).message);
    }
    return null;
  }

  private async takeSensorList(message: Buffer<ArrayBufferLike>, device: Device) {
    try {
      const sensors = await takeOverSensors(message.toString(), device);
      if (sensors) this.sensorsChanged(sensors, device);
    } catch (e) {
      console.error("Error setting devices applied", e);
    }
  }

  /** Command Center listens to this. */
  private sensorsChanged(sensors: DeviceSensor[], device: Device) {
    return this._sensorQueue.add(this.QUEUE_DEVICE_SENSOR, { sensors, device });
  }

  private async takeAnswer(message: Buffer<ArrayBufferLike>, device: Device) {
    try {
      const command = await takeAnswer(message.toString(), device);
      if (command && (await sensorAnswered(command, device))) {
        await this.sensorsChanged(
          await DeviceSensor.findBy({ device: device.id }),
          device,
        );
      }
    } catch (error) {
      console.error("Could not read an answer:", (error as Error).message);
    }
  }

  private async sendTimeConfig(device: Device) {
    const topic = `/Config/${device.identity}/Time`;
    const currentDate = new Date();
    const currentUTCTimestamp = currentDate.toUTCString();
    const timePayload = {
      time: currentUTCTimestamp,
      unix: Math.floor(currentDate.getTime() / 1000),
    };

    const subscriptions = ServiceRunner.getSubscriptionsBase();
    for (const sub of subscriptions) {
      await DeviceShadowManager.sendMQTTMessage(
        sub + topic,
        JSON.stringify(timePayload),
      );
    }
  }

  private async processActions(
    topic: string,
    message: Buffer<ArrayBufferLike>,
    device: Device,
  ) {
    if (this.isVariableOrFunctionTopic(topic, device.identity)) {
      await this.takeAnswer(message, device);
    } else if (this.isRegistrationTopic(device.identity, topic)) {
      // Handle registration topic
      console.log(`Device ${device.identity} registered.`);
      await this.createRegistrationEntry(message);
    } else if (this.isHeartbeatTopic(topic)) {
      // Handle heartbeat topic
      console.log(`Device ${device.identity} heartbeat received.`);
      const heartbeat = await this.saveHeartbeat(message);
      const sys = (heartbeat as Heartbeat | null)?.sys;
      for (const settle of [() => settingsTried(device, sys?.set), () => apnInUse(device, sys)]) {
        await settle().catch((error) =>
          console.error("New settings of a device were not kept:", error.message),
        );
      }
      await takePosition(device, sys).catch((error) =>
        console.error("The place of a device was not saved:", error.message),
      );
    } else if (this.isOtaTopic(device.identity, topic)) {
      console.log(`Device ${device.identity} OTA update received.`);
      await this.processOtaUpdate(message, device);
    } else if (this.isConfigTimeTopic(topic)) {
      await this.sendTimeConfig(device);
    } else if (this.isConfigTopic(topic)) {
      // Handle config topic
      console.log(`Device ${device.identity} config received.`);
      await this.checkTopicForDeviceConfig(topic, message, device);
    } else if (this.isMaintenanceTopic(topic)) {
      console.log(`Device ${device.identity} maintenance received.`);
      this.checkTopicForDeviceForMaintenance(topic, message, device);
    } else if (this.isDeliveryTopic(topic)) {
      console.log(`Device ${device.identity} delivery received.`);
      await this.checkTopicForwarderForDevice(topic, message, device);
    } else if (this.deviceSyncTopic(topic)) {
      await this.takeSensorList(message, device);
    }
  }

  private static async runForwardJob(
    data: {
      targets: ForwarderTarget[];
      fwd: Forwarder;
      ctx: MsgCtx;
      attempts: number;
    },
    delayMs: number = 0,
  ) {
    {
      DeviceShadowManager._forwardQueue.add(
        DeviceShadowManager.QUEUE_FORWARD_REQUEST,
        data,
        {
          removeOnComplete: true,
          removeOnFail: 1,
          delay: delayMs,
        },
      );
    }
  }

  public static async sendMQTTMessage(topic: string, message: string = "") {
    await MqttClientManager.getClient().publish(topic, message);
  }

  private static async processDeviceStream(job: JobValue) {
    const { topic, message, device } = job.data as {
      topic: string;
      message: Buffer<ArrayBufferLike>;
      device: Device | null;
    };

    if (!device) {
      return;
    }

    if (isFromUs(topic)) {
      return;
    }
    // First, because others read what comes next, such as an answer to an update.
    try {
      await deviceSaid(device, topic, message.toString());
    } catch (error) {
      console.error("Could not look for problems:", (error as Error).message);
    }
    await DeviceShadowManager.get.processActions(topic, message, device);
    await deviceSpoke(device.identity);
  }

  public static async sendHttp(url: string, request: RequestInit) {
    const results = await fetch(url, request);
    if (!results.ok) {
      throw new Error(
        `HTTP request failed: ${results.status} ${results.statusText}`,
      );
    }
    try {
      return await results.json();
    } catch {
      return results.text();
    }
  }

  public static sendMQTTForwardMessage({ topic, body }: ForwarderDeliverables) {
    if (!topic) {
      throw new Error("No topic provided for MQTT message");
    }
    return DeviceShadowManager.sendMQTTMessage(topic, body as string);
  }

  public static sendHttpMessage({
    url,
    headers,
    body,
    method = "POST",
  }: ForwarderDeliverables) {
    return DeviceShadowManager.sendHttp(url, {
      headers,
      body: JSON.stringify(body),
      method,
    });
  }

  private static async processPayloadForwardMessage(job: JobValue) {
    const data = job.data as {
      targets: ForwarderTarget[];
      fwd: Forwarder;
      ctx: MsgCtx;
      attempts: number;
    };

    const targets = [...data.targets];

    try {
      for (const target of targets) {
        // we do this at runtime to ensure we have the latest context
        // console.log("Processing forwarder target:", data.ctx, target);
        const { deliverables } = ForwarderService.renderTargetDeliverables(
          target,
          data.ctx,
        );
        if (!deliverables) {
          continue;
        }
        if (target.kind === ForwarderTargetKind.HTTP) {
          data.ctx.artifacts = await DeviceShadowManager.sendHttpMessage(
            deliverables,
          );
          DeviceShadowManager._forwardQueueArtifacts.add(
            DeviceShadowManager.QUEUE_FORWARD_ARTIFACTS,
            {
              target,
              deliverables,
              ctx: data.ctx,
              fwd: data.fwd,
            },
            {
              removeOnComplete: true,
              removeOnFail: 1,
            },
          );
        } else if (target.kind === ForwarderTargetKind.MQTT) {
          await DeviceShadowManager.sendMQTTForwardMessage(deliverables);
        }
        // we remove the target once processed
        data.targets.unshift();
      }
    } catch (e) {
      console.error("Error processing forwarder targets:", e);
      const { template } = data.ctx;
      if (!template) {
        return;
      }
      const maxAttempts = template.retryPolicy?.maxAttempts || 0;
      const delayMs = template.retryPolicy?.backoffMs || 5 * 60 * 1000; // default to 5 minutes

      if (data.attempts > maxAttempts && maxAttempts !== -1) {
        return console.log("Max attempts reached");
      }
      console.log("Reattempting forwarder job in", delayMs, "ms");
      await DeviceShadowManager.runForwardJob(
        {
          targets: data.targets,
          fwd: data.fwd,
          ctx: data.ctx,
          attempts: data.attempts + 1,
        },
        delayMs,
      );
    }
  }

  private async processForwarderCallback(
    targets: ForwarderTarget[],
    fwd: Forwarder,
    ctx: MsgCtx,
  ) {
    await DeviceShadowManager.runForwardJob({
      targets: [...targets],
      ctx: { ...ctx },
      fwd: fwd,
      attempts: 0,
    });
  }

  private async processForwarder(
    device: Device,
    payload: {
      topic: string;
      message: Buffer<ArrayBufferLike> | string;
      _uid: UUID;
      device: Device;
    },
  ) {
    const forwarder = new ForwarderService();
    // What is sent on stays as it was before devices had a site.
    const { site, ...known } = payload.device;
    payload = { ...payload, device: known as Device };

    try {
      const sensors = await DeviceSensor.findBy({ device: device.id });
      const system = CertificateManager.instance.id;
      const { DEVICE, SITE, SENSOR, SYSTEM } = ParameterValueOwnerBy;
      const owners = [
        { owner: device.id, ownedBy: DEVICE },
        ...(site ? [{ owner: site, ownedBy: SITE }] : []),
        ...[...new Set(sensors.map(({ sensor }) => sensor))].map((owner) => ({
          owner,
          ownedBy: SENSOR,
        })),
        ...(system ? [{ owner: system, ownedBy: SYSTEM }] : []),
      ];
      await forwarder.processMessageForDevice(
        owners as { owner: UUID; ownedBy: ParameterValueOwnerBy }[],
        payload,
        this.processForwarderCallback.bind(this),
      );
    } catch (e) {
      console.error("Error processing forwarder:", e);
    }
  }

  public async processEvents(
    topic: string,
    message: Buffer<ArrayBufferLike> | string,
  ) {
    const messageStr = message.toString();
    if (topic.includes("/otaUpdate/")) {
      // Our own order to a device, heard back. Its key is for the device only.
      message = withoutFirmwareKey(messageStr);
    }
    message = await withoutSecretValue(topic, message.toString());
    const device = await this.pullDevice(messageStr, topic);
    const reading =
      device && !isFromUs(topic) && idOfReading(device.identity, messageStr);
    if (reading && (await DeviceStream.existsBy({ id: reading }))) {
      console.log(`Device ${device.identity} sent a reading again`);
      return { topic, message, _uid: generateUniqueUUID(), device };
    }
    const stored = reading || generateUniqueUUID();
    await this.applyStream(topic, message, device, stored);
    const send = {
      topic,
      message,
      _uid: generateUniqueUUID(),
      device,
    };

    if (device) {
      // Device found, process the event
      this._queue.add(
        this.QUEUE_CONNECTION_MESSAGE,
        { ...send, message: message.toString() },
        { removeOnComplete: true, removeOnFail: 500 },
      );
      await takeMessage(device, topic, message.toString(), stored).catch((error) =>
        console.error("A message did not get into the flows:", error.message),
      );
      await this.processForwarder(device, send);
    }
    return send;
  }
}
