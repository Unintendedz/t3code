import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EventId,
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import { ForkEditThreadResult } from "@t3tools/contracts/forkEdit";
import { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ForkEditHttp from "./editForkHttp.ts";

class ForkEditTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.fork) {}

const decodeForkResult = Schema.decodeUnknownEffect(Schema.toCodecJson(ForkEditThreadResult));
const decodeAppThread = Schema.decodeSync(OrchestrationV2AppThread);
const now = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");

const makeSourceThread = (instanceId: string, model: string) =>
  decodeAppThread({
    id: "source-thread",
    projectId: "source-project",
    title: "Original session",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: "source-thread", parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });

const makeCapturingAdapter = (options: {
  readonly instanceId: string;
  readonly driver: string;
  readonly supportsInjectHistory: boolean;
  readonly onInject?: (
    history: ProviderAdapter.ProviderAdapterHistoricalContext,
  ) => Effect.Effect<void>;
  readonly onStartTurn: (input: ProviderAdapter.ProviderAdapterTurnInput) => Effect.Effect<void>;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  const instanceId = ProviderInstanceId.make(options.instanceId);
  const driver = ProviderDriverKind.make(options.driver);
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: Effect.fn("ForkEditTestAdapter.openSession")(function* (session) {
      const openedAt = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: session.runtimePolicy.cwd ?? "/test",
          model: session.modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: openedAt,
          updatedAt: openedAt,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: (input) =>
          Effect.succeed({
            id:
              input.existingProviderThread?.id ??
              ProviderThreadId.make(`provider-thread:${instanceId}:${input.threadId}`),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: session.providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: `fresh-native:${instanceId}:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: openedAt,
            updatedAt: openedAt,
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        ...(options.supportsInjectHistory
          ? {
              injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                (options.onInject?.(history) ?? Effect.void).pipe(Effect.as(true)),
            }
          : {}),
        startTurn: (turnInput) =>
          Effect.gen(function* () {
            yield* options.onStartTurn(turnInput);
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: ProviderTurnId.make(`turn:${turnInput.attemptId}`),
              runOrdinal: turnInput.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: ({ providerThread }) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        rollbackThread: ({ providerThread }) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        forkThread: ({ sourceProviderThread }) => Effect.succeed(sourceProviderThread),
      };
    }),
  };
};

const serveForkEditHttp = (options: {
  readonly scopes: () => ReadonlyArray<AuthEnvironmentScope>;
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly runEffectWorker?: boolean;
  readonly sourceThread?: OrchestrationV2AppThread;
}) =>
  Effect.gen(function* () {
    const sourceThread = options.sourceThread ?? makeSourceThread("codex", "gpt-5.4");
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "fork-edit-http" },
      ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? []),
      { runEffectWorker: options.runEffectWorker ?? false },
    );
    const settingsLayer = ServerSettings.layerTest({});
    const services = yield* Layer.build(
      Layer.mergeAll(
        runtime,
        ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mergeAll(runtime, CommandReceiptStore.layer)),
        ),
      ).pipe(Layer.provideMerge(settingsLayer), Layer.provideMerge(SqlitePersistence.layerMemory)),
    );
    const eventSink = Context.get(services, EventSinkV2);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-source-thread"),
          type: "thread.created",
          threadId: sourceThread.id,
          providerInstanceId: sourceThread.providerInstanceId,
          occurredAt: now,
          payload: sourceThread,
        },
      ],
    });
    const routes = HttpApiBuilder.layer(ForkEditTestApi).pipe(
      Layer.provide(ForkEditHttp.layer),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set<AuthEnvironmentScope>(options.scopes()),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(services)),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { services, sourceThread, handler };
  });

const postEditFork = (
  handler: (request: Request) => Promise<Response>,
  sourceThreadId: ThreadId,
  body: unknown,
) =>
  Effect.promise(() =>
    handler(
      new Request(`http://localhost/api/fork/threads/${sourceThreadId}/edit-fork`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        },
        body: JSON.stringify(body),
      }),
    ),
  );

it.effect("enforces operate scope, validates input, and persists edited fork history", () =>
  Effect.gen(function* () {
    let scopes: ReadonlyArray<AuthEnvironmentScope> = ["orchestration:read"];
    const { services, sourceThread, handler } = yield* serveForkEditHttp({
      scopes: () => scopes,
    });

    const forbidden = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId: "edited-fork-1",
      messages: [{ role: "user", text: "Edited ask" }],
    });
    expect(forbidden.status).toBe(403);

    scopes = ["orchestration:operate"];

    const emptyRejected = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId: "edited-fork-empty",
      messages: [],
    });
    expect(emptyRejected.status).toBe(400);

    const blankRejected = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId: "edited-fork-blank",
      messages: [{ role: "user", text: "   " }],
    });
    expect(blankRejected.status).toBe(400);

    const missingSource = yield* postEditFork(handler, ThreadId.make("missing-thread"), {
      targetThreadId: "edited-fork-missing",
      messages: [{ role: "user", text: "Edited ask" }],
    });
    expect(missingSource.status).toBe(404);

    const targetThreadId = ThreadId.make("edited-fork-1");
    const created = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId,
      title: "Custom edited fork",
      messages: [
        { role: "user", text: "Rewritten request 1" },
        { role: "assistant", text: "Rewritten response 1" },
      ],
    });
    expect(created.status).toBe(200);
    const decoded = yield* decodeForkResult(yield* Effect.promise(() => created.json()));
    expect(decoded).toEqual({
      threadId: targetThreadId,
      projectId: sourceThread.projectId,
    });

    const duplicate = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId,
      messages: [{ role: "user", text: "Duplicate" }],
    });
    expect(duplicate.status).toBe(400);

    const threadManagement = Context.get(services, ThreadManagementService.ThreadManagementService);
    const snapshot = yield* threadManagement.getThreadSnapshot(targetThreadId);
    expect(snapshot.projection.thread.title).toBe("Custom edited fork");
    expect(snapshot.projection.thread.historyOrigin).toBe("v1_import");
    expect(snapshot.projection.thread.forkedFrom).toBeNull();
    expect(snapshot.projection.thread.lineage).toEqual({
      parentThreadId: sourceThread.id,
      relationshipToParent: "fork",
      rootThreadId: sourceThread.id,
    });
    expect(
      snapshot.projection.visibleTurnItems.map((row) => ({
        type: row.item.type,
        text: "text" in row.item ? row.item.text : null,
      })),
    ).toEqual([
      { type: "user_message", text: "Rewritten request 1" },
      { type: "assistant_message", text: "Rewritten response 1" },
    ]);
  }),
);

it.live("delivers edited fork history via injectHistory on Codex-style adapters", () =>
  Effect.gen(function* () {
    const injectedDeferred =
      yield* Deferred.make<ProviderAdapter.ProviderAdapterHistoricalContext>();
    const turnStartedDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>();

    const adapter = makeCapturingAdapter({
      instanceId: "codex",
      driver: "codex",
      supportsInjectHistory: true,
      onInject: (history) => Deferred.succeed(injectedDeferred, history).pipe(Effect.asVoid),
      onStartTurn: (turnInput) =>
        Deferred.succeed(turnStartedDeferred, turnInput).pipe(Effect.asVoid),
    });

    const { services, sourceThread, handler } = yield* serveForkEditHttp({
      scopes: () => ["orchestration:operate"],
      adapters: [adapter],
      runEffectWorker: true,
      sourceThread: makeSourceThread("codex", "gpt-5.4"),
    });

    const targetThreadId = ThreadId.make("edited-fork-codex");
    const response = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId,
      messages: [
        { role: "user", text: "Edited question for Codex" },
        { role: "assistant", text: "Edited answer for Codex" },
      ],
    });
    expect(response.status).toBe(200);

    const orchestrator = Context.get(services, Orchestrator.OrchestratorV2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("cmd-codex-follow-up"),
      threadId: targetThreadId,
      messageId: MessageId.make("msg-codex-follow-up"),
      text: "Follow up after edit",
      attachments: [],
      modelSelection: sourceThread.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const injected = yield* Deferred.await(injectedDeferred).pipe(Effect.timeout("10 seconds"));
    const turnInput = yield* Deferred.await(turnStartedDeferred).pipe(Effect.timeout("10 seconds"));

    expect(injected.messages.map((m) => ({ role: m.role, text: m.text }))).toEqual([
      { role: "user", text: "Edited question for Codex" },
      { role: "assistant", text: "Edited answer for Codex" },
    ]);
    expect(turnInput.message.text).toBe("Follow up after edit");
  }),
);

it.live("delivers edited fork history inline on adapters without injectHistory", () =>
  Effect.gen(function* () {
    const turnStartedDeferred = yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>();

    const adapter = makeCapturingAdapter({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      supportsInjectHistory: false,
      onStartTurn: (turnInput) =>
        Deferred.succeed(turnStartedDeferred, turnInput).pipe(Effect.asVoid),
    });

    const { services, sourceThread, handler } = yield* serveForkEditHttp({
      scopes: () => ["orchestration:operate"],
      adapters: [adapter],
      runEffectWorker: true,
      sourceThread: makeSourceThread("claudeAgent", "claude-sonnet-4-6"),
    });

    const targetThreadId = ThreadId.make("edited-fork-claude");
    const response = yield* postEditFork(handler, sourceThread.id, {
      targetThreadId,
      messages: [
        { role: "user", text: "Edited question for Claude" },
        { role: "assistant", text: "Edited answer for Claude" },
      ],
    });
    expect(response.status).toBe(200);

    const orchestrator = Context.get(services, Orchestrator.OrchestratorV2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("cmd-claude-follow-up"),
      threadId: targetThreadId,
      messageId: MessageId.make("msg-claude-follow-up"),
      text: "Continue from edited Claude fork",
      attachments: [],
      modelSelection: sourceThread.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const turnInput = yield* Deferred.await(turnStartedDeferred).pipe(Effect.timeout("10 seconds"));
    expect(turnInput.message.text).toContain("Edited question for Claude");
    expect(turnInput.message.text).toContain("Edited answer for Claude");
    expect(turnInput.message.text).toContain("User message:\nContinue from edited Claude fork");
    expect(turnInput.inlineContextLength).toBeGreaterThan(0);
  }),
);
