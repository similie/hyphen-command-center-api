import { reachesDevices } from "../commands";
import { mqttTopicMatch } from "../forwarder";
import { ServiceRunner } from "../runner";
import { Stop } from "./problem";

/** Where a flow may not publish, or nothing when it may. */
export const checkTopic = (topic: string) => {
  // The broker breaks the whole connection over a topic that it can't have.
  if (!topic || /[+#\0]/.test(topic) || Buffer.byteLength(topic) > 256 || topic.split("/").length > 8) {
    return new Stop("wrong", { what: "The topic" });
  }
  if (reachesDevices(topic)) return new Stop("topic_devices", { topic });
  const back = ServiceRunner.getSubscriptions().some(
    (ours) => mqttTopicMatch(topic, ours) || `${topic}/#` === ours,
  );
  return back ? new Stop("topic_ours", { topic }) : undefined;
};
/** For the topics a flow listens to. */
export const isPattern = (topic: unknown): topic is string =>
  typeof topic === "string" &&
  topic.length <= 256 &&
  !topic.includes("\0") &&
  topic !== "" &&
  topic.split("/").every((part, i, all) => !/[+#]/.test(part) || part === "+" || (part === "#" && i === all.length - 1));
