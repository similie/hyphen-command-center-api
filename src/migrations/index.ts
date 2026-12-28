import type { QueryRunner } from "@similie/ellipsies";
import { addStartingHighlights } from "../services/starters";

/**
 * Every change to the tables needs a line here, even when it has nothing to
 * do, because this list is how an install knows that it needs the update.
 * New tables and columns come from the models by themselves. What a model
 * can't say, such as moving data, goes in `run`. It happens once per install.
 */
export const migrations: {
  name: string;
  run?: (db: QueryRunner) => Promise<void>;
}[] = [{ name: "2026-12 sites and highlights", run: addStartingHighlights }];
