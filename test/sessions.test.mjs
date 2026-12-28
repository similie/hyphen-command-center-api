import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { ROLE, call, sign, stack } from "./support/api.mjs";

const redis = await createClient({ url: stack.redis }).connect();
after(() => redis.quit());
/** What Command Center writes when someone is blocked or changes password. */
const endSessions = (uid, at = Date.now()) => redis.set(`session-valid-after:${uid}`, JSON.stringify(at), { EX: 60 });
const person = (role = ROLE.ADMIN, uid = randomUUID()) => ({ uid, token: (more) => sign({ uid, user: { uid, role }, ...more }) });
const status = async (as) => (await call("GET", "devices", { as })).status;

test("ended sessions are refused on the next request, new ones work", async () => {
  const { uid, token } = person();
  const [plain, exact] = [token(), token({ issued: Date.now() })];
  assert.deepEqual([await status(plain), await status(exact)], [200, 200]);
  await new Promise((r) => setTimeout(r, 5));
  await endSessions(uid);
  assert.deepEqual([await status(plain), await status(exact)], [401, 401]);
  assert.equal(await status(token({ issued: Date.now() })), 200, "signed in again");
});

test("ending one person's sessions leaves everyone else signed in", async () => {
  const [one, two] = [person(), person()];
  const other = two.token();
  await endSessions(one.uid);
  assert.equal(await status(other), 200);
});

test("a session that names nobody, or two different people, is refused", async () => {
  const uid = randomUUID();
  for (const payload of [{ user: { role: ROLE.ADMIN } }, { uid, user: { role: ROLE.ADMIN } }, { uid, user: { uid: randomUUID(), role: ROLE.ADMIN } }])
    assert.equal(await status(sign(payload)), 401, JSON.stringify(payload));
});
