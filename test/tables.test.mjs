// The update of the tables, on throwaway databases beside the one of the API.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { stack } from "./support/api.mjs";

const { DataSource } = createRequire(import.meta.url)("@similie/ellipsies");
const root = new URL("..", import.meta.url).pathname;
const today = readFileSync(new URL("support/tables-2026-12.sql", import.meta.url), "utf8");
const settings = { host: "127.0.0.1", port: Number(stack.dbPort), username: "postgres", password: "test" };
const open = [];
const connect = async (database) => {
  const source = await new DataSource({ type: "postgres", ...settings, database }).initialize();
  open.push(source);
  return source;
};
after(() => Promise.all(open.map((source) => source.destroy())));

/** `args` can end with a pattern: seeing it in the output is enough, for a program that goes on. */
const run = (database, file, ...args) =>
  new Promise((resolve) => {
    const enough = args.at(-1) instanceof RegExp ? args.pop() : undefined;
    const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", file, ...args], {
      cwd: root,
      // A group of its own, because tsx starts the real program as its child.
      detached: true,
      env: { PATH: process.env.PATH, HOME: "/nonexistent", DB_HOST: settings.host, DB_PORT: String(settings.port), DB_USER: "postgres", DB_PASSWORD: "test", DB_DATABASE: database, REDIS_CONFIG_URL: "redis://127.0.0.1:9", TEST_CONTROL_PORT: "0", JWT_CLIENT_SECRET: "test-only-secret-0123456789", ENV_SECRET_KEY: "k".repeat(32), AWS_EC2_METADATA_DISABLED: "true" },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => {
        output += d;
        if (enough?.test(output)) end();
      });
    const end = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const late = setTimeout(end, 60000);
    child.on("exit", (code) => {
      clearTimeout(late);
      end();
      resolve({ code, output });
    });
  });
const update = (database, ...args) => run(database, "src/migrate.ts", ...args);

let count = 0;
const old = async (fill = "") => {
  const name = `old_${process.pid}_${count++}`;
  const main = await connect("hyphen_api");
  await main.query(`create database ${name}`);
  const db = await connect(name);
  await db.query(today + fill);
  return { name, db };
};
/** Every column, default, constraint and index, by name. */
const layout = async (db) =>
  (
    await db.query(`
      select concat_ws(' ', table_name, column_name, data_type, column_default, is_nullable) as line from information_schema.columns where table_schema = 'public' and table_name <> 'schema_migration'
      union all select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace and conrelid <> 0 and conrelid::regclass::text <> 'schema_migration'
      union all select indexdef from pg_indexes where schemaname = 'public' and tablename <> 'schema_migration' order by 1`)
  ).map((r) => r.line);

const DEVICE = "00000000-0000-4000-8000-0000000000d1";
const FILL = `
  insert into device (id, name, identity, created_at, updated_at) values ('${DEVICE}', 'River', 'river-1', now(), now());
  insert into sensor (name, identity, description, max, sensor_type, meta, created_at, updated_at) values
    ('Our own weather name', 'all_weather', 'edited', 1, 'sdi-12', '{"mine": true}', now(), now()),
    ('Something else', 'geiger', null, 0, 'i2c', '{}', now(), now());`;

// Each has its own database.
describe("the update of the tables", { concurrency: 4 }, () => {
test("an existing install gets the same tables as a new one, and keeps what is in them", async () => {
  const { name, db } = await old(FILL);
  const first = await update(name);
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(await layout(db), await layout(await connect("hyphen_api")));
  assert.deepEqual(await db.query("select name, site from device"), [{ name: "River", site: null }]);
  assert.deepEqual(await db.query("select name, identity, description, meta from sensor order by identity"), [
    { name: "Our own weather name", identity: "all_weather", description: "edited", meta: { mine: true } },
    { name: "Something else", identity: "geiger", description: null, meta: {} },
  ]);
  // Only for the sensors this install really has.
  const [{ id }] = await db.query("select id from sensor where identity = 'all_weather'");
  const highlights = await db.query("select name, sources from highlight order by position");
  assert.ok(highlights.length >= 7);
  assert.ok(highlights.every((h) => h.sources.every((s) => s.sensor === id)));
});

test("on an install that has highlights already, the ones we started with become map layers", async () => {
  const { name, db } = await old(FILL);
  assert.equal((await update(name)).code, 0);
  // As it was before map layers: one changed since, and one of their own.
  await db.query("alter table highlight drop column on_map");
  await db.query("delete from schema_migration where name = '2026-12 map layers'");
  await db.query("insert into highlight (name, sources, created_at, updated_at) values ('Level', '[]', now(), now())");
  const again = await update(name);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual((await db.query("select name from highlight where on_map order by name")).map((h) => h.name), ["Air temperature", "Rain"]);
});

test("bars that are there already add up over a longer time, and only once", async () => {
  const { name, db } = await old(FILL);
  assert.equal((await update(name)).code, 0);
  const kinds = async () => Object.fromEntries((await db.query("select name, over_time from highlight where name in ('Rain', 'Level', 'Air temperature')")).map((h) => [h.name, h.over_time]));
  // As it was in 2.3.0.
  await db.query("alter table highlight drop column over_time");
  await db.query("drop table reading_hour, reading_fill");
  await db.query("delete from schema_migration where name = '2027-01 hours of readings'");
  await db.query("insert into highlight (name, sources, show, created_at, updated_at) values ('Level', '[]', 'bar', now(), now())");
  const again = await update(name);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await kinds(), { Rain: "total", Level: "total", "Air temperature": "average" });
  assert.equal((await db.query("select count(*)::int as n from reading_hour"))[0].n, 0, "the hours come later, while the API runs");
  await db.query("update highlight set over_time = 'average' where name = 'Level'");
  assert.equal((await update(name)).code, 0);
  assert.equal((await kinds()).Level, "average", "somebody chose that");
});

test("finished firmware needs one table, two columns and the words for two commands, which somebody may have written already", async () => {
  const { name, db } = await old(FILL);
  assert.equal((await update(name)).code, 0);
  const whole = await layout(db);
  const words = async () => (await db.query("select name, description from command_description order by name")).map((d) => `${d.name}: ${d.description}`);
  const before = await words();
  // As it was in 2.4.0, where somebody changed the words for another command.
  await db.query("drop table firmware");
  await db.query("alter table device_profile drop column firmware");
  await db.query("alter table device drop column elevation");
  await db.query("delete from schema_migration where name = '2027-01 finished firmware'");
  await db.query("delete from command_description where name in ('changeSettings', 'getPosition', 'forgetPhones')");
  const again = await update(name);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await layout(db), whole);
  assert.deepEqual(await words(), before.filter((line) => !line.startsWith("forgetPhones")), "only the new ones come");

  // The app has to know the new answers about an APN, unless somebody wrote their own.
  const apn = async () => (await db.query("select refusals, confirm from command_description where name = 'setApn'"))[0];
  const described = await apn();
  assert.deepEqual(described.refusals.map(({ answer }) => answer), ["-1", "-2", "-3", "-4", "-5"]);
  const once = (refusals, confirm) => db.query("update command_description set refusals = $1, confirm = $2 where name = 'setApn'", [JSON.stringify(refusals), confirm]);
  for (const [refusals, confirm, after] of [
    [described.refusals.slice(0, 1), null, described],
    [described.refusals.slice(0, 1), "Ours", { ...described, confirm: "Ours" }],
    [[{ answer: "-1", reason: "Ours" }], null, { refusals: [{ answer: "-1", reason: "Ours" }], confirm: null }],
  ]) {
    await once(refusals, confirm);
    await db.query("delete from schema_migration where name = '2027-01 finished firmware'");
    assert.equal((await update(name)).code, 0);
    assert.deepEqual(await apn(), after);
  }

  await db.query("update command_description set description = 'ours' where name = 'changeSettings'");
  await db.query("delete from schema_migration where name = '2027-01 finished firmware'");
  assert.equal((await update(name)).code, 0);
  assert.deepEqual((await words()).filter((line) => line.startsWith("changeSettings")), ["changeSettings: ours"]);
});

test("the update can run twice, and never puts back what someone changed or deleted", async () => {
  const { name, db } = await old(FILL);
  assert.equal((await update(name)).code, 0);
  await db.query("delete from highlight where name <> 'Rain'");
  await db.query("update highlight set name = 'Regen', unit = 'in'");
  const again = await update(name);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /up to date/i);
  assert.deepEqual(await db.query("select name, unit from highlight"), [{ name: "Regen", unit: "in" }]);
});

test("the API doesn't start on tables that need the update, and doesn't change them", async () => {
  const { name, db } = await old(FILL);
  const before = await layout(db);
  const { code, output } = await run(name, "test/support/serve.ts");
  assert.equal(code, 1, output.slice(-400));
  assert.match(output, /backup/i);
  assert.match(output, /run migrate/);
  assert.deepEqual(await layout(db), before);
});

test("it can show what it would do without doing it", async () => {
  const { name, db } = await old();
  const before = await layout(db);
  const { code, output } = await update(name, "--show");
  assert.equal(code, 0, output);
  assert.match(output, /CREATE TABLE "site"/);
  assert.deepEqual(await layout(db), before);
});

test("an older install is brought up to date too, and nothing is ever removed", async () => {
  const { name, db } = await old(`${FILL}
    alter table device drop column tz_offset_hours;
    drop table device_sensor;
    alter table device add column added_by_hand text;
    create index by_hand on device (notes);
    update device set added_by_hand = 'keep';`);
  const { code, output } = await update(name);
  assert.equal(code, 0, output);
  const lines = (await layout(db)).join("\n");
  assert.match(lines, /device tz_offset_hours/);
  assert.match(lines, /device_sensor key/);
  assert.match(lines, /by_hand/);
  assert.deepEqual(await db.query("select added_by_hand from device"), [{ added_by_hand: "keep" }]);
});

test("commands that were still being sent stop, and nothing is lost", async () => {
  const { name, db } = await old(`${FILL}
    insert into device_config (id, identity, state, action_name, action_type, value, created_at, updated_at) values
      ('00000000-0000-4000-8000-0000000000c1', 'river-1', 0, 'reboot', 'Function', null, now() - interval '3 months', now()),
      ('00000000-0000-4000-8000-0000000000c2', 'river-1', 1, 'reboot', 'Function', '1', now(), now());
    insert into device_profile (name, def_config_schema, created_at, updated_at) values ('Ours', '{"wifi_ssid": "kept"}', now(), now());`);
  const { code, output } = await update(name);
  assert.equal(code, 0, output);
  assert.deepEqual(await db.query("select state, value, sent_count from device_config order by id"), [
    { state: 3, value: null, sent_count: 1 },
    { state: 1, value: "1", sent_count: 0 },
  ]);
  assert.deepEqual(await db.query("select def_config_schema, sensor_limit from device_profile"), [{ def_config_schema: { wifi_ssid: "kept" }, sensor_limit: null }]);
});

test("a new install starts without anybody's WiFi", async () => {
  const main = await connect("hyphen_api");
  const [profile] = await main.query("select def_config_schema, sensor_limit from device_profile where name = 'HyphenElemental4'");
  assert.deepEqual([profile.def_config_schema.wifi_ssid, profile.def_config_schema.wifi_pass, profile.sensor_limit], ["", "", 7]);
});

test("a failed update leaves everything as it was", async () => {
  const { name, db } = await old(`${FILL} create table site (id text);`);
  const before = await layout(db);
  const { code, output } = await update(name);
  assert.notEqual(code, 0);
  assert.match(output, /Nothing was changed/);
  assert.deepEqual(await layout(db), before);
});

test("the sensors we start with stay deleted once somebody deletes them", async () => {
  const main = await connect("hyphen_api");
  const [{ n }] = await main.query("select count(*)::int as n from sensor where identity in ('all_weather', 'soil_moisture', 'battery')");
  assert.equal(n, 3, "a new install starts with them");
  const { name, db } = await old(FILL);
  assert.equal((await update(name)).code, 0);
  await db.query("delete from sensor");
  // The tables and seeds come first.
  const { output } = await run(name, "test/support/serve.ts", /API running/);
  assert.match(output, /API running/, "it is past the tables");
  assert.deepEqual(await db.query("select count(*)::int as n from sensor"), [{ n: 0 }]);
});
});
