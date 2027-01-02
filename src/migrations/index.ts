import type { QueryRunner } from "@similie/ellipsies";
import {
  addStartingCommands,
  addStartingHighlights,
  addStartingLayers,
  describeNewApn,
} from "../services/starters";

export const PROBLEMS_SINCE = "2026-12 device problems";

/**
 * Every change to the tables needs a line here, even when it has nothing to
 * do, because this list is how an install knows that it needs the update.
 * New tables and columns come from the models by themselves. What a model
 * can't say, such as moving data, goes in `run`. It happens once per install.
 */
export const migrations: {
  name: string;
  run?: (db: QueryRunner) => Promise<void>;
}[] = [
  { name: "2026-12 sites and highlights", run: addStartingHighlights },
  {
    name: "2026-12 commands",
    run: async (db) => {
      await addStartingCommands(db);
      // Older versions sent these again after every message, without end.
      await db.query(
        `UPDATE "device_config" SET "state" = 3, "sent_count" = 1 WHERE "state" = 0`,
      );
    },
  },
  { name: "2026-12 map layers", run: addStartingLayers },
  // The day that this is done also decides which problems are news.
  { name: PROBLEMS_SINCE },
  { name: "2026-12 visits to devices" },
  { name: "2026-12 heartbeats by device" },
  { name: "2026-12 flows" },
  { name: "2026-12 agents" },
  { name: "2026-12 settings of a device for flashing" },
  { name: "2026-12 events" },
  {
    name: "2027-01 hours of readings",
    run: async (db) => {
      // A bar is how much there was since the one before.
      await db.query(`UPDATE "highlight" SET "over_time" = 'total' WHERE "show" = 'bar'`);
    },
  },
  { name: "2027-01 public pages" },
  {
    name: "2027-01 finished firmware",
    run: async (db) => {
      await addStartingCommands(db, ["changeSettings", "getPosition"]);
      await describeNewApn(db);
    },
  },
];
