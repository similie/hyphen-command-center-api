import { QueueManager } from "@similie/hyphen-command-server-types";
import { Firmware } from "../../models";
import { byVersion, FirmwareProblem } from "./package";
import { collect, keepFirmware, listFirmware, noteLook, placeToLook } from "./versions";

/** Looks for new versions of the finished firmware. Who signed one is checked when it is kept. */
type Release = {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: { name?: unknown; browser_download_url?: unknown }[];
};
type Found = { software: string; version: string; board: string; url: string };

const PATIENCE = 2 * 60_000;

const ask = async (url: string) => {
  const { host } = new URL(url);
  let answer: Response;
  try {
    answer = await fetch(url, {
      headers: { "User-Agent": "hyphen-command-center" },
      signal: AbortSignal.timeout(PATIENCE),
    });
  } catch {
    throw new FirmwareProblem(`${host} can't be reached`);
  }
  if (!answer.ok) {
    await answer.body?.cancel();
    throw new FirmwareProblem(`${host} answered with ${answer.status}`);
  }
  try {
    return await collect(answer.body ?? (async function* () {})());
  } catch (error) {
    if (error instanceof FirmwareProblem) throw error;
    throw new FirmwareProblem(`The connection to ${host} broke off`);
  }
};

/** One file per kind of board: hyphen-os-0.2.0-t-pcie-sim7600.json */
const filesOf = ({ tag_name, draft, prerelease, assets }: Release): Found[] => {
  const version = String(tag_name ?? "").replace(/^v/, "");
  if (draft || prerelease || !version) return [];
  return (assets ?? []).flatMap(({ name, browser_download_url: url }) => {
    const [software, board, ...more] = String(name ?? "").replace(/\.json$/, "").split(`-${version}-`);
    return String(name).endsWith(".json") && software && board && !more.length && typeof url === "string"
      ? [{ software, version, board, url }]
      : [];
  });
};
const readReleases = (raw: Buffer): Release[] => {
  try {
    const all = JSON.parse(raw.toString());
    if (Array.isArray(all)) return all;
  } catch {}
  throw new FirmwareProblem("The answer wasn't a list of versions");
};

/** Only the newest for each kind of board. An older one can be loaded as a file. */
const fetchNewest = async (api: string, again: boolean) => {
  const all = readReleases(await ask(`${api}/releases?per_page=30`)).flatMap(filesOf);
  all.sort((a, b) => byVersion(a.version, b.version));
  const kinds = new Set<string>();
  const problems: string[] = [];
  for (const { url, ...which } of all) {
    const kind = `${which.software} ${which.board}`;
    if (kinds.has(kind)) continue;
    kinds.add(kind);
    const there = await Firmware.findOne({ where: which, select: { id: true, package: true } });
    if (there && (there.package || !again)) continue;
    try {
      await keepFirmware(await ask(url), "web");
    } catch (error) {
      if (!(error instanceof FirmwareProblem)) throw error;
      // The other kinds of board still get theirs.
      problems.push(`${which.software} ${which.version} for ${which.board}: ${error.message}`);
    }
  }
  return problems.join(". ") || undefined;
};

/** `again` also takes one that was removed here. That is for a person who asks for it. */
export const lookForFirmware = async (again = false) => {
  const place = placeToLook();
  if (!place) return;
  let problem: string | undefined;
  try {
    problem = await fetchNewest(place.api, again);
  } catch (error) {
    if (!(error instanceof FirmwareProblem)) console.error("Looking for new firmware failed:", error);
    problem = error instanceof FirmwareProblem ? error.message : "Something went wrong on this server";
  }
  await noteLook(problem);
};
export const lookNow = async () => {
  await lookForFirmware(true);
  return listFirmware();
};

const QUEUE = "firmware-look";
const DAY = 24 * 60 * 60_000;
/** Once a day. The plan is in Redis under one name, however many copies start. */
export const startFirmware = async () => {
  const queue = QueueManager.get.queue(QUEUE);
  if (!placeToLook()) {
    await queue.removeJobScheduler(QUEUE);
    return;
  }
  QueueManager.get.worker(QUEUE, () => lookForFirmware());
  await queue.upsertJobScheduler(
    QUEUE,
    { every: DAY },
    { name: QUEUE, opts: { removeOnComplete: true, removeOnFail: 1 } },
  );
};
