import { QueueManager } from "@similie/hyphen-command-server-types";
import { countHours } from "./hours";

const QUEUE = "reading-hours";
/** The plan is in Redis under one name, however many copies start. */
export const startHistory = async () => {
  const queue = QueueManager.get.queue(QUEUE);
  QueueManager.get.worker(QUEUE, countHours);
  await queue.upsertJobScheduler(QUEUE, { every: 60_000 }, { name: QUEUE, opts: { removeOnComplete: true, removeOnFail: 1 } });
};
