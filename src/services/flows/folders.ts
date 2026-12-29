import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What Hyphen brings along as JSON files in `src`, and what an install adds in
 * a folder that a setting names. One with a mistake is left out.
 */
export const readFolders = async (
  { ours, setting, what }: { ours: string; setting: string; what: string },
  take: (content: any) => unknown,
) => {
  const reason = (error: unknown) => (error as Error).message;
  const read = async (folder: string) => {
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
      try {
        await take(JSON.parse(readFileSync(join(folder, file), "utf8")));
      } catch (error) {
        console.error(`Left out the ${what} ${file}: ${reason(error)}`);
      }
    }
  };
  await read(fileURLToPath(new URL(`../../${ours}`, import.meta.url)));
  const theirs = process.env[setting];
  if (!theirs) return;
  try {
    await read(theirs);
  } catch (error) {
    console.error(`Could not read ${setting}: ${reason(error)}`);
  }
};
