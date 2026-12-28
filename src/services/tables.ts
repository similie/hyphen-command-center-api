import { DataSource, Ellipsies, type QueryRunner } from "@similie/ellipsies";
import * as models from "../models";
import { migrations } from "../migrations";
import { addStartingSensors } from "./starters";

const RECORD = "schema_migration";
/** Any number, as long as every API on this database uses the same one. */
const LOCK = 1798443304;
/** Making a column optional or taking its default away loses nothing. */
const REMOVES =
  /\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|TYPE|SEQUENCE|SCHEMA|VIEW|MATERIALIZED)\b/i;

export const databaseSettings = () => ({
  database: process.env.DB_DATABASE || "hyphen_api",
  username: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD || "postgres",
  host: process.env.DB_HOST || "localhost",
  port: process.env.DB_PORT ? +process.env.DB_PORT : 5432,
});

const withDatabase = async <T>(use: (db: DataSource) => Promise<T>) => {
  const db = new DataSource({
    type: "postgres",
    ...databaseSettings(),
    entities: Ellipsies.toFunctions(models as any),
    synchronize: false,
  });
  await db.initialize();
  try {
    return await use(db);
  } finally {
    await db.destroy();
  }
};

/** Installs that start together must not all make the tables. */
const alone = async <T>(db: DataSource, work: () => Promise<T>) => {
  const lock = db.createQueryRunner();
  try {
    await lock.query("SELECT pg_advisory_lock($1)", [LOCK]);
    return await work();
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
    await lock.release();
  }
};

const exists = async (db: DataSource | QueryRunner, table: string) =>
  (await db.query("SELECT to_regclass($1) IS NOT NULL AS found", [`public.${table}`]))[0]
    .found as boolean;

const waiting = async (db: DataSource) => {
  const done: { name: string }[] = (await exists(db, RECORD))
    ? await db.query(`SELECT "name" FROM "${RECORD}"`)
    : [];
  return migrations.filter(({ name }) => !done.some((d) => d.name === name));
};

const difference = async (db: DataSource) => {
  const { upQueries } = await db.driver.createSchemaBuilder().log();
  return {
    adds: upQueries.filter(({ query }) => !REMOVES.test(query)),
    /** Never done, only said. */
    removes: upQueries.filter(({ query }) => REMOVES.test(query)),
  };
};

/** All of it or nothing. */
const bringUpToDate = async (db: DataSource) => {
  const { adds, removes } = await difference(db);
  const steps = await waiting(db);
  const work = db.createQueryRunner();
  await work.startTransaction();
  try {
    const hadSensors = await exists(work, "sensor");
    for (const { query, parameters } of adds) await work.query(query, parameters);
    if (!hadSensors) await addStartingSensors(work);
    await work.query(
      `CREATE TABLE IF NOT EXISTS "${RECORD}" ("name" varchar PRIMARY KEY, "done_at" timestamptz NOT NULL DEFAULT now())`,
    );
    for (const { name, run } of steps) {
      await run?.(work);
      await work.query(`INSERT INTO "${RECORD}" ("name") VALUES ($1)`, [name]);
    }
    await work.commitTransaction();
  } catch (error) {
    await work.rollbackTransaction();
    throw error;
  } finally {
    await work.release();
  }
  return { adds, removes, steps };
};

/** What the update would do. Changes nothing. */
export const showUpdate = () =>
  withDatabase(async (db) => ({
    ...(await difference(db)),
    steps: await waiting(db),
  }));

/** For `npm run migrate`, by hand and after a backup. */
export const updateTables = () =>
  withDatabase((db) => alone(db, () => bringUpToDate(db)));

/**
 * A new, empty database gets its tables here. One that is in use is never
 * changed by a start: somebody makes a backup and runs the update.
 */
export const checkTables = () =>
  withDatabase((db) =>
    alone(db, async () => {
      if (!(await exists(db, "device"))) return void (await bringUpToDate(db));
      if (!(await waiting(db)).length) return;
      throw new Error(
        "This version needs an update of the database. Make a backup first, then run: npm run migrate",
      );
    }),
  );
