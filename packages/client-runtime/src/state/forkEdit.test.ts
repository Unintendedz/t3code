import { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { extractEditableTranscriptMessages } from "./forkEdit.ts";

const now = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");
const threadId = ThreadId.make("thread-1");

describe("extractEditableTranscriptMessages", () => {
  it("extracts user messages, assistant messages, and plans while counting omitted activity", () => {
    const items: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-1"),
        item: {
          id: TurnItemId.make("item-1"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "user_message",
          messageId: MessageId.make("msg-1"),
          inputIntent: "turn_start",
          text: "First request",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-2"),
        item: {
          id: TurnItemId.make("item-2"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          type: "command_execution",
          input: "ls -la",
          output: "ok",
          status: "completed",
          title: "Run ls",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-3"),
        item: {
          id: TurnItemId.make("item-3"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          type: "assistant_message",
          messageId: MessageId.make("msg-2"),
          text: "   ",
          streaming: false,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        position: 3,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item-4"),
        item: {
          id: TurnItemId.make("item-4"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          type: "proposed_plan",
          planId: "plan-1" as never,
          markdown: "## Step 1\nDo the thing",
          streaming: false,
          status: "completed",
          title: "Plan",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ];

    const result = extractEditableTranscriptMessages(items);
    expect(result.omittedActivityCount).toBe(1);
    expect(
      result.messages.map((entry) => ({
        role: entry.role,
        text: entry.text,
        sourceKind: entry.sourceKind,
      })),
    ).toEqual([
      { role: "user", text: "First request", sourceKind: "user_message" },
      { role: "assistant", text: "## Step 1\nDo the thing", sourceKind: "proposed_plan" },
    ]);
  });
});
