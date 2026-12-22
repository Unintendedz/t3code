import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ForkEditMessageRole = Schema.Literals(["user", "assistant"]);
export type ForkEditMessageRole = typeof ForkEditMessageRole.Type;

export const ForkEditMessage = Schema.Struct({
  role: ForkEditMessageRole,
  text: Schema.String,
  createdAt: Schema.optionalKey(Schema.String),
});
export type ForkEditMessage = typeof ForkEditMessage.Type;

export const ForkEditThreadInput = Schema.Struct({
  targetThreadId: ThreadId,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  messages: Schema.Array(ForkEditMessage),
});
export type ForkEditThreadInput = typeof ForkEditThreadInput.Type;

export const ForkEditThreadResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
});
export type ForkEditThreadResult = typeof ForkEditThreadResult.Type;
