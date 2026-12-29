import type { FlowTemplate } from "../../models/types";
import { isObject } from "../objects";
import { checkDocument, mentioned, readDocument } from "./document";
import { readFolders } from "./folders";

/**
 * Drawings to start from. Each is a JSON file. A step that sends or asks has
 * the name of a service there, and the connection of whoever takes it later.
 */
const known = new Map<string, FlowTemplate>();

const PARTS = ["format", "name", "title", "about", "notes", "document"];
export const readTemplate = async (value: unknown): Promise<FlowTemplate> => {
  const wrong = (what: string): never => {
    throw new Error(what);
  };
  if (!isObject(value)) return wrong("It isn't a template");
  const other = Object.keys(value).find((key) => !PARTS.includes(key));
  if (other) wrong(`A template has no "${other}"`);
  const { format, name, title, about, notes } = value as FlowTemplate;
  if (format !== 1) wrong('It needs "format": 1. A higher one is for a newer Hyphen.');
  if (typeof name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) wrong("The name has small letters, numbers and dashes");
  if (known.has(name)) wrong(`There is a template called "${name}" already`);
  if (typeof title !== "string" || !title.trim()) wrong("The title is missing");
  if (![about ?? "", notes ?? ""].every((text) => typeof text === "string")) wrong('"about" and "notes" are texts');
  const document = readDocument(value.document);
  const { problems } = await checkDocument(document, {
    // Sites, devices and highlights are of one install, so a template can't name them.
    start: document.start.from.kind === "everything",
    highlights: [],
    connections: mentioned(document).connections.map((service) => ({ id: service, service })),
  });
  if (problems.length) {
    const [{ step, text }] = problems;
    wrong(step ? `Step "${step}": ${text}` : text);
  }
  return { format, name, title, ...(about && { about }), ...(notes && { notes }), document };
};

/** After the packages are there, because they can bring services along. */
export const loadTemplates = () =>
  readFolders({ ours: "templates", setting: "HYPHEN_TEMPLATES", what: "template" }, async (content) => {
    const template = await readTemplate(content);
    known.set(template.name, template);
  });

export const allTemplates = () => [...known.values()].sort((a, b) => a.title.localeCompare(b.title));
