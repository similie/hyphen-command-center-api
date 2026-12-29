import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkService } from "./support/api.mjs";

test("the example in the page about connections works", async () => {
  const page = readFileSync(new URL("../docs/connections.md", import.meta.url), "utf8");
  const [, example] = /```json\n([\s\S]*?)```/.exec(page);
  assert.deepEqual(await checkService(JSON.parse(example)), { fine: true });
});
