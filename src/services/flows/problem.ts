import type { FlowProblem } from "../../models/types";

/** Everything that can be wrong with a flow, and what to do about it. */
const TEXTS = {
  // the drawing
  no_steps: () => "Add a step. Nothing happens with a message yet.",
  sends_nothing: () => "This flow doesn't send anything.",
  no_start: ({ kind }) =>
    kind === "connection" ? "Choose the connection whose answers come in" : `Choose the ${kind} that the messages come from`,
  topic_form: ({ topic }) => `"${topic}" isn't a topic. + stands for one part, and # for the rest, at the end.`,
  wire_end: () => "This wire has no step at one of its ends",
  wire_out: ({ out }) => `This step has no way out called "${out}"`,
  wire_twice: () => "Two wires connect the same steps",
  circle: () => "This wire goes back to an earlier step, so a message would never get out",
  not_reached: () => "No message comes here. Connect it to a step before it.",
  goes_nowhere: () => "What this step does isn't used. Connect it to a next step.",
  // the settings of a step
  missing: ({ what }) => `${what} is missing`,
  wrong: ({ what }) => `${what} isn't right`,
  no_path: ({ reference }) => `"${reference}" isn't a place in a message`,
  not_there: ({ reference }) => `"${reference}" isn't known here. The step that finds it has to come before this one.`,
  not_always_there: ({ reference }) => `"${reference}" is only known when the message came through the step that finds it`,
  no_highlight: () => "The highlight that this step uses is gone. Choose another.",
  no_connection: () => "Choose a connection",
  goes_round: () => "What it answers comes back into this flow, so this would never end",
  no_action: () => "Choose what to do with this connection",
  same_name: ({ name }) => `Several fields become "${name}". The last one in the message wins, and the others are lost.`,
  shared_name: ({ name }) => `Several fields can become "${name}". When a message has more than one of them, only the last one is kept.`,
  code: ({ reason, line }) => (line ? `Line ${line}: ${reason}` : String(reason)),
  topic_devices: ({ topic }) => `Devices listen to "${topic}". A flow can't send commands.`,
  topic_ours: ({ topic }) => `Hyphen listens to "${topic}" itself, so this message would come back`,
  // while it runs
  no_value: ({ reference }) => `"${reference}" is empty in this message, and it is needed here`,
  not_text: ({ field }) => `"${field}" isn't text, so there is nothing to decode`,
  not_decoded: ({ field, reason }) => `"${field}" can't be decoded: ${reason}`,
  not_object: ({ field }) => `"${field}" can't be set, because the part before it holds a value`,
  no_fields: ({ field }) => `There are no fields in "${field}"`,
  not_list: () => "This isn't a list",
  too_many: ({ most }) => `This makes more than ${most} messages out of one`,
  nothing_back: () => "The code gave nothing back. Return the message, or null to stop here.",
  too_long: ({ seconds }) => `The code took longer than ${seconds} seconds`,
  too_big: () => "The result is too big",
  behind: () => "More comes in than may go out, and the line is a day long",
  gone: () => "The connection is gone",
  failed: ({ reason }) => String(reason),
} satisfies Record<string, (values: Record<string, string | number>) => string>;
export type ProblemCode = keyof typeof TEXTS;
type Values = Record<string, string | number>;

export const problem = (code: ProblemCode, values: Values = {}, step?: string): FlowProblem => ({
  ...(step !== undefined && { step }),
  code,
  values,
  text: (TEXTS[code] as (values: Values) => string)(values),
});

/** Ends the way of a message, and says why. */
export class Stop extends Error {
  public constructor(
    public readonly code: ProblemCode,
    public readonly values: Values = {},
  ) {
    super(problem(code, values).text);
  }
}
