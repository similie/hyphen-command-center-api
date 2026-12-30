// Runs the code of people inside a small JavaScript engine of its own. It gets
// a message as text and gives text back. There are no files, no network, no
// settings and no other messages in there. Plain JavaScript, because a worker
// starts from this file.
import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";

const engine = await getQuickJS();
const FILE = "code.js";
/** The first line is ours, so line 2 is the first one of the code. */
const wrap = (code) =>
  `(function (message, device, received, found) {\n${code}\n})`;
/** What it writes to the console. */
const LINES = 20;
const LONGEST = 500;
const START = `
  globalThis.said = [];
  globalThis.console = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((name) => [name, (...parts) => {
    if (said.length < ${LINES}) said.push(parts.map((part) => typeof part === "string" ? part : JSON.stringify(part) ?? String(part)).join(" ").slice(0, ${LONGEST}));
  }]));`;
const RUN = `
  const { message, device, received, found } = JSON.parse(input);
  const back = code(message, device, received, found);
  if (typeof back?.then === "function") throw new Error("Code can't wait for something in here");
  back === undefined ? undefined : JSON.stringify(back);`;

const lineOf = (error) => {
  const line = Number(error?.lineNumber ?? new RegExp(`${FILE}:(\\d+)`).exec(error?.stack ?? "")?.[1]);
  return line > 1 ? line - 1 : undefined;
};

const run = ({ code, input }) => {
  const { seconds, memory, result } = workerData;
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(memory);
  runtime.setMaxStackSize(512 * 1024);
  const until = Date.now() + seconds * 1000;
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(until));
  const vm = runtime.newContext();
  const evaluate = (text, file) => {
    const answer = vm.evalCode(text, file);
    if (!answer.error) return answer.value;
    const error = vm.dump(answer.error);
    answer.error.dispose();
    throw Object.assign(new Error("refused"), { inside: error ?? {} });
  };
  /** The code can put anything there. */
  const heard = () => {
    const said = evaluate("said", "said.js").consume((value) => vm.dump(value));
    const lines = Array.isArray(said) ? said.filter((one) => typeof one === "string") : [];
    return lines.slice(0, LINES).map((one) => one.slice(0, LONGEST));
  };
  try {
    evaluate(START, "start.js").dispose();
    evaluate(wrap(code), FILE).consume((value) => vm.setProp(vm.global, "code", value));
    if (input === undefined) return {};
    vm.newString(input).consume((value) => vm.setProp(vm.global, "input", value));
    const back = evaluate(RUN, "run.js").consume((value) => vm.dump(value));
    const said = heard();
    if (back === undefined) return { problem: "nothing_back", said };
    if (back.length > result) return { problem: "too_big", said };
    return { back, said };
  } catch (error) {
    if (!error.inside) throw error;
    if (Date.now() >= until) return { problem: "too_long" };
    const { inside } = error;
    const reason = typeof inside === "object" ? `${inside.name ?? "Error"}: ${inside.message ?? ""}` : String(inside);
    let said = [];
    try {
      said = heard();
    } catch {
      // Then only the reason is known.
    }
    return { problem: "code", reason: reason.slice(0, 300), line: lineOf(inside), said };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
};

parentPort.on("message", (order) => {
  let answer;
  try {
    answer = run(order);
  } catch (error) {
    // The engine itself broke. The next code gets a new one.
    parentPort.postMessage({ id: order.id, problem: "code", reason: String(error?.message ?? error).slice(0, 300), broken: true });
    return process.exit(1);
  }
  parentPort.postMessage({ id: order.id, ...answer });
});
parentPort.postMessage({ ready: true });
