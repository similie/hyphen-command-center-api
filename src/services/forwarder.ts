import {
  Decoder,
  Forwarder,
  ForwarderTemplate,
  ForwardMap,
  ParameterValue,
} from "src/models";
import {
  ForwarderTarget,
  ForwarderTargetKind,
  HttpTarget,
  MqttTarget,
  MsgCtx,
  ParameterValueOwnerBy,
} from "src/models/types";
import { In } from "@similie/ellipsies";
import fetch, { RequestInit } from "node-fetch";
import { UUID, SimilieQuery } from "@similie/hyphen-command-server-types";
import { reachesDevices } from "./commands";

/** The rule for a topic with + and #, as MQTT has them. The database understands it too. */
export function topicRule(pattern: string) {
  const esc = (s: string) => s.replace(/([$^\\.?*+()[\]{}|])/g, "\\$1");
  return (
    "^" +
    pattern
      .split("/")
      .map((seg) => {
        if (seg === "+") return "[^/]+";
        if (seg === "#") return ".+";
        return esc(seg);
      })
      .join("/") +
    "$"
  );
}
export function mqttTopicMatch(topic: string, pattern: string) {
  return new RegExp(topicRule(pattern)).test(topic);
}

/** The database gives them in any order. A template says which comes first. */
const inOrder = <T extends { id?: unknown }>(found: T[], ids: string[]) =>
  ids.flatMap((id) => found.find((one) => one.id === id) ?? []);

export class ForwarderService {
  constructor() {}
  async processMessageForDevice(
    owners: { owner: UUID; ownedBy: ParameterValueOwnerBy }[],
    ctx: MsgCtx,
    cb: (
      target: ForwarderTarget[],
      fwd: Forwarder,
      ctx: MsgCtx,
    ) => Promise<void>,
  ) {
    if (!owners.length) return;
    const forwarders = await Forwarder.find({
      where: owners.map((of) => ({ enabled: true, ...of })),
      order: { order: "ASC", createdAt: "ASC" },
    });
    // we only process forwarders whose topic pattern matches the incoming topic
    const matches = forwarders.filter((f) =>
      mqttTopicMatch(ctx.topic, f.topicPattern),
    );

    if (!matches.length) return;

    for (const fwd of matches) {
      try {
        // Decoders change what they get, so each starts with its own.
        await this.runForwarder(fwd, { ...ctx, device: { ...ctx.device } }, cb);
      } catch (e) {
        // TODO: log, retry policy, DLQ, metrics
        console.error(`[Forwarder:${fwd.name}] failed`, e);
      }
    }
  }

  private convertToDecodeContent(ctx: MsgCtx) {
    return {
      ...ctx,
      uid: ctx._uid,
      message: ctx.message,
    };
  }

  private runMapper(
    transformed: Record<string, any>,
    maps: ForwardMap[],
    ctx: MsgCtx,
  ) {
    const hashedValues = new Map<string, string>();
    for (const map of maps) {
      const values = map.values || ({} as Record<string, string>);
      for (const [key, template] of Object.entries(values)) {
        if (hashedValues.has(key)) continue; // already set by a previous map
        hashedValues.set(
          key,
          ForwarderService.interpolate(template, {
            payload: transformed,
            context: ctx,
          }),
        );
      }
    }
    const sendTransformed = {};
    const keySet = new Set<string>();
    for (const key of Object.keys(transformed || {})) {
      if (keySet.has(key)) continue; // already set by a map
      keySet.add(key);
      const value = transformed[key];
      const mappedValue = hashedValues.get(key);
      sendTransformed[mappedValue || key] = value;
    }
    return sendTransformed;
  }

  private async pullKeys(fwd: Forwarder, ctx: MsgCtx) {
    const keys: Record<string, Record<string, string>> = {};
    ctx.keys = keys;
    const keyValues = await ParameterValue.find({
      where: {
        owner: fwd.id,
        ownedBy: ParameterValueOwnerBy.INTEGRATION,
      },
    });

    if (!keyValues.length) return keys;

    for (const kv of keyValues) {
      const originalVal = kv.value;
      const decoded = kv.decrypt();
      keys[kv.id] = {
        [kv.key]: decoded.value || originalVal,
      };
    }
    ctx.keys = keys;
    return keys;
  }

  private static parseHeaders(targetHeaders: string[] | UUID[], ctx: MsgCtx) {
    const headers: Record<string, string> = {};
    for (const h of targetHeaders || []) {
      if (!ctx.keys || !ctx.keys.hasOwnProperty(h)) {
        continue;
      }
      const head = ctx.keys[h];
      for (const [k, val] of Object.entries(head)) {
        const value = ForwarderService.interpolate(val, ctx);
        headers[k] = value;
      }
    }
    return headers;
  }

  private static createBodyContext(
    bodyTemplate: string[] | UUID[],
    ctx: MsgCtx,
  ) {
    const body: Record<string, string> = {
      ...(ctx.artifacts && typeof ctx.artifacts === "object"
        ? ctx.artifacts
        : ctx.payload && typeof ctx.payload === "object"
        ? ctx.payload
        : {}),
    };
    for (const key of bodyTemplate) {
      if (!ctx.keys.hasOwnProperty(key)) {
        continue;
      }
      const v = ctx.keys[key];
      for (const [k, val] of Object.entries(v)) {
        const value = ForwarderService.interpolate(val, ctx);
        body[k] = value;
      }
    }
    return body;
  }

  public async sendHttp(url: string, request: RequestInit) {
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

  private static processHTTPTarget(target: HttpTarget, ctx: MsgCtx) {
    const url = ForwarderService.interpolate(target.urlTemplate, ctx);
    const headers = ForwarderService.parseHeaders(target.headers || [], ctx);
    const body = ForwarderService.createBodyContext(
      target.bodyTemplate || [],
      ctx,
    );
    target.deliverables = {
      url,
      headers,
      body,
      method: target.method,
    };
    return target;
  }

  private static processMQTTTarget(target: MqttTarget, ctx: MsgCtx) {
    // console.log("Processing MQTT Target:", target, ctx);
    const topic = ForwarderService.interpolate(target.topicTemplate, ctx);
    const body = ForwarderService.createBodyContext(
      target.payloadTemplate || [],
      ctx,
    );
    // What the message holds is part of the topic, so it is only known now.
    if (!topic || /[+#\0]/.test(topic) || reachesDevices(topic)) {
      console.warn("Not forwarded, this topic isn't for other systems:", target.topicTemplate);
      return { ...target, deliverables: undefined };
    }
    target.deliverables = {
      topic,
      body: JSON.stringify(body),
      url: "",
      headers: {},
    };
    return target;
  }

  public static renderTargetDeliverables(target: ForwarderTarget, ctx: MsgCtx) {
    if (target.kind === ForwarderTargetKind.MQTT) {
      return ForwarderService.processMQTTTarget(target as MqttTarget, ctx);
    } else if (target.kind === ForwarderTargetKind.HTTP) {
      return ForwarderService.processHTTPTarget(target as HttpTarget, ctx);
    }
    throw new Error(`Unknown target kind`);
  }

  private async runForwarder(
    fwd: Forwarder,
    ctx: MsgCtx,
    cb: (
      target: ForwarderTarget[],
      fwd: Forwarder,
      ctx: MsgCtx,
    ) => Promise<void>,
  ) {
    // 1) Decode
    let decoded: any = ctx.message;
    if (Buffer.isBuffer(decoded)) decoded = decoded; // keep; decoders handle buffers/strings

    await this.pullKeys(fwd, ctx);

    const template = await ForwarderTemplate.findOne({
      where: { id: fwd.template },
    });
    if (!template) {
      return;
    }
    ctx.template = template;
    if (template.decoderIds?.length) {
      const decoders = inOrder(
        await Decoder.findBy({ id: In(template.decoderIds) }),
        template.decoderIds,
      );
      for (const dec of decoders) {
        if (!dec) continue;
        // each decoder takes the output of the previous as input
        ctx.message = await Decoder.decode(
          dec,
          this.convertToDecodeContent(ctx),
        );
        ctx.payload = ctx.message; // also set payload for templates
      }
    }
    if (template.condition) {
      const ok = await SimilieQuery.evaluate(template.condition, ctx);
      if (!ok) return;
    }

    // 2) Map transforms
    if (template.mapIds?.length) {
      const maps = inOrder(
        await ForwardMap.findBy({ id: In(template.mapIds) }),
        template.mapIds,
      );
      //   console.log("GOT THESE MAPS", ctx.payload, fwd.mapIds, maps);
      if (
        typeof ctx.payload === "object" &&
        !Array.isArray(ctx.payload) &&
        maps.length
      ) {
        ctx.message = this.runMapper(ctx.message, maps, ctx);
        ctx.payload = ctx.message;
      }
    }

    if (template.transformerIds?.length) {
      const decoders = inOrder(
        await Decoder.findBy({ id: In(template.transformerIds) }),
        template.transformerIds,
      );
      for (const dec of decoders) {
        if (!dec) continue;
        // each decoder takes the output of the previous as input
        ctx.message = await Decoder.decode(
          dec,
          this.convertToDecodeContent(ctx),
        );
        ctx.payload = ctx.message; // also set payload for templates
      }
    }
    await cb(fwd.targets || [], fwd, ctx);
  }

  public static interpolate(template: string, bag: Record<string, any>) {
    return template.replace(/\{([^}]+)\}/g, (_, expr) => {
      // allow literal payload injection (already JSON string)
      if (expr === "payload") {
        return typeof bag.payload === "string"
          ? bag.payload
          : JSON.stringify(bag.payload);
      }
      const val = SimilieQuery.get(bag, expr.trim());
      return val == null ? "" : String(val);
    });
  }
}
