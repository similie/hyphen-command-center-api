import { Worker } from "node:worker_threads";
import { Stop, type ProblemCode } from "./problem";

/**
 * Where the code of a step runs: a thread of its own, with a JavaScript engine
 * of its own inside. What happens there can't hold up or see the rest.
 */
const LIMITS = { seconds: 0.5, memory: 32 * 1024 * 1024, result: 1024 * 1024 };
/** The engine stops code by itself. This is for when that doesn't work. */
const PATIENCE = LIMITS.seconds * 1000 + 1500;

type Order = { code: string; input?: string };
type Answer = {
  back?: string;
  said?: string[];
  problem?: ProblemCode;
  reason?: string;
  line?: number;
  /** The engine is no use any more. */
  broken?: boolean;
};
type Job = Order & { done: (answer: Answer) => void };

let box: Promise<Worker> | undefined;
const line: Job[] = [];
let busy = false;

const open = () => {
  if (box) return box;
  const mine = new Promise<Worker>((resolve, reject) => {
    const worker = new Worker(new URL("./box-worker.mjs", import.meta.url), {
      workerData: LIMITS,
      env: {},
      // Without a stack of this size, code that calls itself breaks the engine.
      resourceLimits: { stackSizeMb: 8, maxOldGenerationSizeMb: 128 },
    });
    worker.unref();
    worker.once("message", () => resolve(worker));
    worker.once("error", reject);
    worker.once("exit", () => {
      forget(mine);
      reject(new Error("The code can't run now"));
    });
  });
  return (box = mine);
};
const forget = (one: Promise<Worker> | undefined) => {
  if (box === one) box = undefined;
};

const ask = async ({ code, input }: Order): Promise<Answer> => {
  const mine = open();
  const worker = await mine;
  return new Promise((resolve) => {
    const end = (answer: Answer) => {
      clearTimeout(late);
      worker.off("message", end);
      worker.off("exit", broke);
      if (answer.broken) forget(mine);
      resolve(answer);
    };
    const broke = () => end({ problem: "code", reason: "The code broke the engine it runs in" });
    const late = setTimeout(() => {
      forget(mine);
      end({ problem: "too_long" });
      void worker.terminate();
    }, PATIENCE);
    worker.on("message", end);
    worker.on("exit", broke);
    worker.postMessage({ code, input });
  });
};

/** One at a time. The thread can't do more than that. */
const work = async () => {
  if (busy) return;
  busy = true;
  for (let job = line.shift(); job; job = line.shift()) {
    job.done(await ask(job).catch((error) => ({ problem: "code", reason: error.message })));
  }
  busy = false;
};
const inBox = async (order: Order) => {
  const { problem, reason = "", line: at, ...answer } = await new Promise<Answer>((done) => {
    line.push({ ...order, done });
    void work();
  });
  const stop =
    problem &&
    new Stop(problem, {
      ...(problem === "code" && { reason, ...(at && { line: at }) }),
      ...(problem === "too_long" && { seconds: LIMITS.seconds }),
    });
  return { ...answer, stop };
};

export type CodeInput = { message: unknown; device: unknown; received: unknown; found: unknown };

/** `said` is what it wrote to the console, also when it stopped after that. */
export const runCode = async (code: string, input: CodeInput) => {
  const { back, said = [], stop } = await inBox({ code, input: JSON.stringify(input) });
  return stop ? { said, stop } : { said, back: JSON.parse(back!) as unknown };
};
/** Only reads it. Nothing in the code happens. */
export const readCode = async (code: string) => {
  const { stop } = await inBox({ code });
  if (stop) throw stop;
};
