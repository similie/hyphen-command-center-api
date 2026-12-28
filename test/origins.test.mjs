import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { ROLE, session, stack } from "./support/api.mjs";

const redis = await createClient({ url: stack.redis }).connect();
before(() => redis.set("command-center-url", JSON.stringify("https://hyphen.example.test/")));
after(() => redis.quit());

const ask = (origin, options = {}) =>
  fetch(`${stack.api}devices`, { signal: AbortSignal.timeout(5000), ...options, headers: { ...(origin && { origin }), ...options.headers } });
const preflight = (origin) =>
  ask(origin, { method: "OPTIONS", headers: { "access-control-request-method": "PUT", "access-control-request-headers": "authentication,content-type" } });
const allowed = (res) => res.headers.get("access-control-allow-origin");

for (const [what, origin] of [
  ["Command Center on the same machine", "http://127.0.0.1:4173"],
  ["the Application URL from the settings", "https://hyphen.example.test"],
  ["an address from ALLOWED_ORIGINS", "https://extra.example.test"],
  ["one written with a slash at the end", "https://other.example.test"],
  ["the iPhone app", "capacitor://localhost"],
  ["the Android app", "https://localhost"],
]) {
  test(`${what} can use the API`, async () => {
    const first = await preflight(origin);
    assert.equal(first.status, 204);
    assert.equal(allowed(first), origin);
    assert.match(first.headers.get("access-control-allow-methods"), /PUT.*DELETE/);
    assert.match(first.headers.get("access-control-allow-headers"), /authentication/);
    const res = await ask(origin, { headers: { authentication: `Bearer ${session(ROLE.ADMIN)}` } });
    assert.equal(res.status, 200);
    assert.equal(allowed(res), origin);
    assert.match(res.headers.get("vary"), /Origin/);
    assert.equal(allowed(await ask(origin)), origin, "a refusal can be read as well");
  });
}

test("other websites can't", async () => {
  for (const origin of ["https://evil.example", "null", "http://127.0.0.1.evil.example", "https://hyphen.example.test.evil.example", "http://hyphen.example.test", "https://hyphen.example.test:8443", "https://localhost.evil.example", "nonsense"]) {
    assert.equal(allowed(await preflight(origin)), null, origin);
    assert.equal(allowed(await ask(origin, { headers: { authentication: `Bearer ${session(ROLE.ADMIN)}` } })), null, origin);
  }
});

test("devices and servers, which send no address, are not affected", async () => {
  const res = await ask(undefined, { headers: { authentication: `Bearer ${session(ROLE.ADMIN)}` } });
  assert.equal(res.status, 200);
  assert.equal(allowed(res), null);
});
