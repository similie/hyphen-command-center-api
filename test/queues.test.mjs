// What the API keeps in Redis. A busy install would fill it otherwise.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "bullmq";
import { createDevice, forgetFinished, reading, stack } from "./support/api.mjs";

const { hostname: host, port, pathname } = new URL(stack.redis);
const queue = new Queue("process-device-stream", { connection: { host, port: Number(port), db: Number(pathname.slice(1)) } });
after(() => queue.close());
const until = async (check) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
const busy = async () => Object.values(await queue.getJobCounts("waiting", "active", "delayed", "prioritized")).some(Boolean);

test("a message is gone from Redis once it is dealt with", async () => {
  const { identity } = await createDevice();
  await forgetFinished();
  for (let i = 0; i < 5; i++) await reading(identity, { payload: { t: i } });
  assert.ok(await until(async () => !(await busy())), "they are dealt with");
  assert.equal(await queue.getCompletedCount(), 0);
});

test("what an older version left behind is cleared, and nothing else", async () => {
  const redis = await queue.client;
  const many = redis.pipeline();
  for (let i = 1; i <= 2300; i++) {
    many.hset(queue.toKey(`old-${i}`), { name: "x", data: "{}", timestamp: i, finishedOn: i });
    many.zadd(queue.toKey("completed"), i, `old-${i}`);
  }
  await many.exec();
  await queue.add("later", {}, { delay: 3_600_000, jobId: "waits" });
  assert.equal(await queue.getCompletedCount(), 2300);
  await forgetFinished();
  assert.equal(await queue.getCompletedCount(), 0);
  assert.equal((await redis.keys(queue.toKey("old-*"))).length, 0);
  assert.ok(await queue.getJob("waits"), "work that still has to be done stays");
  await queue.remove("waits");
});
