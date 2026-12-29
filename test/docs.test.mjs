import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkService, checkTemplate } from "./support/api.mjs";

const page = readFileSync(new URL("../docs/connections.md", import.meta.url), "utf8");
const [service, template] = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map(([, example]) => JSON.parse(example));

test("the example in the page about connections works", async () => {
  assert.deepEqual(await checkService(service), { fine: true });
});

test("and the drawing to start from uses it as it is", async () => {
  assert.deepEqual(await checkTemplate({ ...template, document: { ...template.document, steps: template.document.steps.map((step) => (step.kind === "send" ? { ...step, settings: { connection: "notebook", action: "jot", values: { line: "x" } } } : step)) } }), { fine: true });
  assert.match((await checkTemplate(template)).reason, /^Step "report": Choose a connection/, "the example service isn't on this server");
  const { connection, action, values } = template.document.steps.at(-1).settings;
  const [{ name, fields }] = service.actions;
  assert.deepEqual([connection, action, Object.keys(values)], [service.name, name, fields.map(({ key }) => key)]);
});
