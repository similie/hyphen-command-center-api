import { readdir, rm, stat, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import unzipper from "unzipper";
import { isId } from "../check";
import { FIRMWARE_KEY_MINUTES } from "../firmware-key";
import { APP } from "./package";

/**
 * The builds that belong to one device. The private key of the device is inside, so none
 * of them stays longer than somebody may need it.
 */
const MINUTE = 60_000;
/** A key that was made just now opens its build for all of its time. */
const KEEP = (FIRMWARE_KEY_MINUTES + 5) * MINUTE;

export const buildsFolder = () =>
  process.env.HOST_BUILDS_PATH || path.join(os.tmpdir(), "similie-builds");
export const buildFile = (build: string, identity: string) =>
  path.join(buildsFolder(), build, `${identity}.zip`);

const unlessGone = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};

/** The part that goes over the air, or nothing when the build isn't there any more. */
export const openBuild = async (build: string, identity: string): Promise<Buffer | undefined> => {
  const file = buildFile(build, identity);
  if (!(await stat(file).catch(unlessGone))) return;
  const { files } = await unzipper.Open.file(file);
  return files.find((one) => one.path.endsWith(APP))?.buffer();
};

/** Its time starts again, for a device that gets a key for it now. */
export const keepBuild = async (build: string, identity: string) => {
  const now = new Date();
  await utimes(buildFile(build, identity), now, now).catch(unlessGone);
};

export const dropBuild = (build: string, identity: string) =>
  unlink(buildFile(build, identity)).catch(unlessGone);

/** Also those that nobody fetched, and the empty folders of the others. */
export const dropOldBuilds = async () => {
  const folder = buildsFolder();
  for (const build of (await readdir(folder).catch(unlessGone)) || []) {
    if (!isId(build)) continue;
    const place = path.join(folder, build);
    try {
      const inside = (await readdir(place)).map((name) => path.join(place, name));
      const times = await Promise.all([place, ...inside].map(async (one) => (await stat(one)).mtimeMs));
      if (Date.now() - Math.max(...times) > KEEP) await rm(place, { recursive: true, force: true });
    } catch (error) {
      // Another copy of this API can be faster.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.error("An old build was not removed:", (error as Error).message);
    }
  }
};

/** Every copy looks for itself: they can run on different machines. */
export const startBuilds = async () => {
  await dropOldBuilds();
  setInterval(dropOldBuilds, 15 * MINUTE).unref();
};
