import { gunzipSync, gzip } from "node:zlib";
import { promisify } from "node:util";
import { IsNull, Not } from "@similie/ellipsies";
import { RedisCache } from "@similie/hyphen-command-server-types";
import { Firmware } from "../../models";
import { isId, refuse } from "../check";
import { trustedKeys } from "./keys";
import { byVersion, type FirmwarePackage, FirmwareProblem, readPackage } from "./package";

/** The finished firmware that this Hyphen has, and where new versions come from. */
export type ShownFirmware = Pick<
  Firmware,
  "software" | "version" | "board" | "size" | "sha256" | "key" | "source"
> & { id: string; by: string | null; at: Date };
export type Looked = { at: string; problem?: string };
export type FirmwareList = {
  /** Where it looks for new versions, when it does. */
  from: string | null;
  looked: Looked | null;
  versions: ShownFirmware[];
};
type Person = { uid: string; name: string };

/** A release has about 3 MB. */
export const MOST = 16 * 1024 * 1024;
const pack = promisify(gzip);

/** What is wrong with a file is for the person who chose it. */
const said = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    if (error instanceof FirmwareProblem) return refuse(error.message);
    throw error;
  }
};

export const collect = async (stream: AsyncIterable<Uint8Array>) => {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    // To the end, because whoever is still sending doesn't hear an answer.
    if (size <= MOST) parts.push(part);
  }
  if (size > MOST) throw new FirmwareProblem("The file is too big to be firmware");
  return Buffer.concat(parts);
};

const shown = ({ id, software, version, board, size, sha256, key, source, personName, updatedAt }: Firmware): ShownFirmware => ({
  id: id as string,
  software,
  version,
  board,
  size,
  sha256,
  key,
  source,
  by: personName ?? null,
  at: updatedAt,
});

/** A whole address is for a server of your own that answers like GitHub, such as Gitea. */
export const placeToLook = () => {
  const set = (process.env.FIRMWARE_REPOSITORY ?? "similie/hyphen-os").trim();
  if (!set) return null;
  if (/^https?:\/\//.test(set)) return { name: set, api: set.replace(/\/+$/, "") };
  return /^[\w.-]+\/[\w.-]+$/.test(set)
    ? { name: set, api: `https://api.github.com/repos/${set}` }
    : null;
};
const LOOKED = "firmware-looked";

export const listFirmware = async (): Promise<FirmwareList> => {
  const [all, looked] = await Promise.all([
    Firmware.findBy({ package: Not(IsNull()) }),
    RedisCache.get<Looked>(LOOKED),
  ]);
  return {
    from: placeToLook()?.name ?? null,
    looked,
    versions: all.map(shown).sort((a, b) => a.board.localeCompare(b.board) || byVersion(a.version, b.version)),
  };
};

/** Takes a file once it is known who signed it. */
export const keepFirmware = async (raw: Buffer, source: Firmware["source"], person?: Person) => {
  const { software, version, board, size, sha256, signed, signature, key } = readPackage(raw, trustedKeys());
  const which = { software, version, board };
  const now = new Date();
  const values = {
    ...which,
    size,
    sha256,
    signed,
    signature,
    key,
    source,
    person: person?.uid ?? null,
    personName: person?.name ?? null,
    package: await pack(raw),
    updatedAt: now,
  };
  await Firmware.createQueryBuilder().insert().values({ ...values, createdAt: now }).orIgnore().execute();
  // One that was removed comes back, but one that is there stays what it is.
  await Firmware.update({ ...which, package: IsNull() }, values);
  const there = await Firmware.findOneByOrFail(which);
  if (there.signed !== signed) {
    throw new FirmwareProblem(`There is another ${software} ${version} for this board already. Remove that one first`);
  }
  return shown(there);
};

/** The same, for a file that somebody chose. */
export const loadFirmware = async (stream: AsyncIterable<Uint8Array>, person: Person) => {
  try {
    return await keepFirmware(await collect(stream), "file", person);
  } catch (error) {
    if (error instanceof FirmwareProblem) return refuse(error.message);
    throw error;
  }
};

/** It stays known, so that Hyphen doesn't fetch it again by itself. */
export const removeFirmware = async (id: unknown) => {
  const firmware = isId(id) ? await Firmware.findOneBy({ id: id as Firmware["id"], package: Not(IsNull()) }) : null;
  if (!firmware) return refuse("There is no such firmware");
  await Firmware.update({ id: firmware.id }, { package: null });
  return shown(firmware);
};

/** With everything in it, checked again. Nothing when there is no such version here. */
export const openFirmware = async (id: unknown): Promise<(FirmwarePackage & { id: string }) | null> => {
  const firmware = isId(id)
    ? await Firmware.findOne({ where: { id: id as Firmware["id"] }, select: { id: true, package: true } })
    : null;
  if (!firmware?.package) return null;
  const raw = gunzipSync(firmware.package, { maxOutputLength: MOST });
  return { ...said(() => readPackage(raw, trustedKeys())), id: firmware.id as string };
};

export const noteLook = (problem?: string) =>
  RedisCache.set(LOOKED, { at: new Date().toISOString(), ...(problem && { problem }) } satisfies Looked);
