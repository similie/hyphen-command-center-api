// Brings the tables of an existing install up to date. Make a backup first.
//
//   npm run migrate              does it
//   npm run migrate -- --show    only says what it would do
import dotenv from "dotenv";
import { showUpdate, updateTables } from "./services/tables";

dotenv.config();

const show = process.argv.includes("--show");
try {
  const { adds, removes, steps } = await (show ? showUpdate() : updateTables());
  for (const { query } of adds) console.log(query);
  for (const { name } of steps) console.log(name);
  if (removes.length) {
    console.log("\nLeft alone, because this never removes anything:");
    for (const { query } of removes) console.log(query);
  }
  const nothing = !adds.length && !steps.length;
  console.log(
    nothing
      ? "\nThe database is up to date."
      : show
        ? "\nNothing was changed. Without --show, the lines above are carried out."
        : "\nThe database is updated. Start the API again.",
  );
  process.exit(0);
} catch (error) {
  console.error(`The update failed: ${(error as Error).message}\nNothing was changed.`);
  process.exit(1);
}
