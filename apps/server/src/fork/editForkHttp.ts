import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EventId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const FORK_EDIT_EVENT_PREFIX = "fork-edit:v1";
const MAX_FORK_EDIT_MESSAGES = 2_000;

function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "fork",
  Effect.fnUntraced(function* (handlers) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    return handlers.handle(
      "editThread",
      Effect.fn("environment.fork.editThread")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        yield* requireEnvironmentScope(AuthOrchestrationOperateScope);

        const { targetThreadId, messages } = args.payload;
        if (
          messages.length === 0 ||
          messages.length > MAX_FORK_EDIT_MESSAGES ||
          messages.some((message) => message.text.trim().length === 0)
        ) {
          return yield* failEnvironmentInvalidRequest("invalid_command");
        }

        const sourceRecords = yield* threadManagement
          .getThreadRecords(args.params.threadId, [])
          .pipe(
            traceLocalHandlerWork,
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal("internal_error", error);
              }),
            ),
          );

        const sourceThread = sourceRecords.thread;
        if (sourceThread.deletedAt !== null) {
          return yield* failEnvironmentNotFound("thread_not_found");
        }

        const existingTarget = yield* threadManagement
          .getThreadShell(targetThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (existingTarget !== null) {
          return yield* failEnvironmentInvalidRequest("invalid_command");
        }

        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const group = settings.threadGroupsEnabled ? (sourceThread.group ?? undefined) : undefined;

        const {
          delegatedFrom: _delegatedFrom,
          workflowRun: _workflowRun,
          handoff: _handoff,
          group: _group,
          linkOrigin: _linkOrigin,
          movedSubagentBranches: _movedSubagentBranches,
          rollbackRequestId: _rollbackRequestId,
          rollbackFailure: _rollbackFailure,
          rollbackUnrestored: _rollbackUnrestored,
          limitRecovery: _limitRecovery,
          lastTitleRegeneration: _lastTitleRegeneration,
          ...inherited
        } = sourceThread;

        const title =
          args.payload.title ?? TrimmedNonEmptyString.make(`${sourceThread.title} (edited)`);

        // Mark `v1_import` with run-less messages and `forkedFrom: null` so the new thread shows
        // only the edited history and hands it to any provider's fresh native session on turn 1.
        const targetThread: OrchestrationV2AppThread = {
          ...inherited,
          ...(group === undefined ? {} : { group }),
          ...(sourceThread.pullRequests === undefined
            ? {}
            : {
                pullRequests: sourceThread.pullRequests.map(({ watch: _watch, ...link }) => link),
              }),
          createdBy: "user",
          creationSource: "web",
          id: targetThreadId,
          title,
          titleRegeneration: null,
          titleRenamed: args.payload.title !== undefined,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: sourceThread.id,
            relationshipToParent: "fork",
            rootThreadId: sourceThread.lineage.rootThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          unsettledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastSnoozeWakeAt: null,
          pinnedAt: null,
          pinOrderKey: null,
          activeOrderKey: null,
          activeOrderAt: null,
          autoSettleDisabledAt: null,
          guestShare: null,
          lastVisitedAt: null,
          opens: null,
          deletedAt: null,
        };

        const historyEvents: ReadonlyArray<OrchestrationV2DomainEvent> = messages.flatMap(
          (message, index) => {
            const parsedAt =
              message.createdAt === undefined ? Option.none() : DateTime.make(message.createdAt);
            const fallbackAt = DateTime.makeUnsafe(nowMs - (messages.length - index));
            return ImportedHistory.importedMessageEvents({
              prefix: FORK_EDIT_EVENT_PREFIX,
              threadId: targetThreadId,
              index,
              message: {
                role: message.role,
                text: message.text,
                createdAt: DateTime.formatIso(Option.getOrElse(parsedAt, () => fallbackAt)),
              },
            });
          },
        );

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make(`${FORK_EDIT_EVENT_PREFIX}:thread:${targetThreadId}:created`),
            type: "thread.created",
            threadId: targetThreadId,
            providerInstanceId: targetThread.providerInstanceId,
            occurredAt: now,
            payload: targetThread,
          },
          ...historyEvents,
        ];

        yield* eventSink.write({ events }).pipe(
          traceLocalHandlerWork,
          Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
        );

        return {
          threadId: targetThreadId,
          projectId: targetThread.projectId,
        };
      }),
    );
  }),
);
