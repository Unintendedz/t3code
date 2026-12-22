import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ForkEditMessage, ForkEditMessageRole } from "@t3tools/contracts/forkEdit";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";
import { createEnvironmentCommand } from "./runtime.ts";

export interface EditableTranscriptMessage {
  readonly id: string;
  readonly sourceItemId: TurnItemId | null;
  readonly role: ForkEditMessageRole;
  readonly text: string;
  readonly originalText: string;
  readonly originalRole: ForkEditMessageRole;
  readonly createdAt: string;
  readonly sourceKind: "user_message" | "assistant_message" | "proposed_plan" | "added";
}

export interface ExtractedEditableTranscript {
  readonly messages: ReadonlyArray<EditableTranscriptMessage>;
  readonly omittedActivityCount: number;
}

/**
 * Extracts editable request/response rows from a thread transcript in timeline order.
 * Non-message activity items (tool calls, diffs, checkpoints) are counted so the UI can note
 * they are not carried into an edited fork.
 */
export function extractEditableTranscriptMessages(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ExtractedEditableTranscript {
  const messages: Array<EditableTranscriptMessage> = [];
  let omittedActivityCount = 0;

  for (const row of items) {
    const item = row.item;
    if (item.type === "user_message") {
      if (item.text.trim().length === 0) continue;
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      messages.push({
        id: row.sourceItemId,
        sourceItemId: row.sourceItemId,
        role: "user",
        text: item.text,
        originalText: item.text,
        originalRole: "user",
        createdAt,
        sourceKind: "user_message",
      });
      continue;
    }
    if (item.type === "assistant_message") {
      if (item.text.trim().length === 0) continue;
      const createdAt = DateTime.formatIso(item.completedAt ?? item.updatedAt);
      messages.push({
        id: row.sourceItemId,
        sourceItemId: row.sourceItemId,
        role: "assistant",
        text: item.text,
        originalText: item.text,
        originalRole: "assistant",
        createdAt,
        sourceKind: "assistant_message",
      });
      continue;
    }
    if (item.type === "proposed_plan") {
      if (item.markdown.trim().length === 0) continue;
      const createdAt = DateTime.formatIso(item.completedAt ?? item.updatedAt);
      messages.push({
        id: row.sourceItemId,
        sourceItemId: row.sourceItemId,
        role: "assistant",
        text: item.markdown,
        originalText: item.markdown,
        originalRole: "assistant",
        createdAt,
        sourceKind: "proposed_plan",
      });
      continue;
    }
    if (
      item.type === "command_execution" ||
      item.type === "file_change" ||
      item.type === "dynamic_tool" ||
      item.type === "web_search" ||
      item.type === "file_search" ||
      item.type === "subagent"
    ) {
      omittedActivityCount += 1;
    }
  }

  return { messages, omittedActivityCount };
}

export function createForkEditEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    editThread: createEnvironmentCommand(runtime, {
      label: "environment-data:fork:edit-thread",
      execute: Effect.fn("forkEdit.editThread")(function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly title?: string;
        readonly messages: ReadonlyArray<ForkEditMessage>;
      }) {
        return yield* executeConnectedEnvironmentHttpRequest({
          group: "fork",
          method: "POST",
          url: (urls) => urls.editThread({ params: { threadId: input.sourceThreadId } }),
          timeoutMs: 60_000,
          request: ({ client, headers }) =>
            client.editThread({
              params: { threadId: input.sourceThreadId },
              headers: withOrchestrationProtocolHeader(headers),
              payload: {
                targetThreadId: input.targetThreadId,
                ...(input.title === undefined ? {} : { title: input.title }),
                messages: input.messages,
              },
            }),
        });
      }),
    }),
  };
}
