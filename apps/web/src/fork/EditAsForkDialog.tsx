import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  extractEditableTranscriptMessages,
  type EditableTranscriptMessage,
} from "@t3tools/client-runtime/state/fork-edit";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ForkEditMessageRole } from "@t3tools/contracts/forkEdit";
import { useNavigate } from "@tanstack/react-router";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  FilePenLineIcon,
  GitForkIcon,
  PlusIcon,
  RotateCcwIcon,
  ScissorsIcon,
  Trash2Icon,
} from "lucide-react";
import { use, useEffect, useRef, useState } from "react";

import { DialogWindow } from "../components/DialogWindow";
import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { Textarea } from "../components/ui/textarea";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { cn, newThreadId } from "../lib/utils";
import { waitForThreadShell } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  closeEditAsForkDialog,
  editAsForkDialogAtom,
  forkEditEnvironment,
  openEditAsForkDialog,
  type EditAsForkDialogRequest,
} from "./editAsForkState";

const DEFAULT_HANDOFF_WARN_BYTES = 60_000;

function formatKilobytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  return `${(bytes / 1_024).toFixed(1)} KB`;
}

function estimatePayloadBytes(messages: ReadonlyArray<EditableTranscriptMessage>): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += new TextEncoder().encode(message.text).length + 96;
  }
  return bytes;
}

function defaultEditedTitle(sourceTitle: string): string {
  return sourceTitle.endsWith(" (edited)") ? sourceTitle : `${sourceTitle} (edited)`;
}

export function EditAsForkDialogHost() {
  const request = useAtomValue(editAsForkDialogAtom);
  if (request === null) return null;
  const close = () => closeEditAsForkDialog(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <EditAsForkDialog request={request} onClose={close} />
    </DialogWindow>
  );
}

export function EditAsForkMessageButton({
  focusItemId,
}: {
  readonly focusItemId?: TurnItemId | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const canOperate = useEnvironmentScope(
    ctx.activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const threadRef = ctx.threadRef;
  if (!canOperate || threadRef === null || ctx.onForkFromRun === undefined) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() =>
            openEditAsForkDialog(threadRef, focusItemId === undefined ? undefined : { focusItemId })
          }
          aria-label={gt`Edit & fork from here`}
        />
      }
      label={<T>Edit & fork from here</T>}
    >
      <FilePenLineIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function EditAsForkDialog({
  request,
  onClose,
}: {
  readonly request: EditAsForkDialogRequest;
  readonly onClose: () => void;
}) {
  const [retryKey, setRetryKey] = useState(0);
  return (
    <EditAsForkDialogBody
      key={retryKey}
      request={request}
      onClose={onClose}
      onRetry={() => setRetryKey((value) => value + 1)}
    />
  );
}

function EditAsForkDialogBody({
  request,
  onClose,
  onRetry,
}: {
  readonly request: EditAsForkDialogRequest;
  readonly onClose: () => void;
  readonly onRetry: () => void;
}) {
  const { threadRef, focusItemId } = request;
  const gt = useGT();
  const resolveMessage = useMessages();
  const navigate = useNavigate();
  const loadThreadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const editThreadFork = useAtomCommand(forkEditEnvironment.editThread, {
    reportFailure: false,
  });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [sourceTitle, setSourceTitle] = useState("");
  const [title, setTitle] = useState("");
  const [initialMessages, setInitialMessages] = useState<ReadonlyArray<EditableTranscriptMessage>>(
    [],
  );
  const [messages, setMessages] = useState<ReadonlyArray<EditableTranscriptMessage>>([]);
  const [omittedActivityCount, setOmittedActivityCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const addedCounterRef = useRef(0);
  const scrolledFocusRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the source thread transcript once when the dialog opens
  useEffect(() => {
    let active = true;
    void loadThreadTranscript({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        setLoadError(squashAtomCommandFailure(result));
        setLoading(false);
        return;
      }
      const transcript = result.value;
      const extracted = extractEditableTranscriptMessages(transcript.items);
      setSourceTitle(transcript.title);
      setTitle(defaultEditedTitle(transcript.title));
      setInitialMessages(extracted.messages);
      setMessages(extracted.messages);
      setOmittedActivityCount(extracted.omittedActivityCount);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [threadRef.environmentId, threadRef.threadId, loadThreadTranscript]);

  const updateMessageText = (id: string, text: string) => {
    setSubmitError(null);
    setMessages((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, text } : entry)),
    );
  };

  const toggleMessageRole = (id: string) => {
    setSubmitError(null);
    setMessages((current) =>
      current.map((entry) =>
        entry.id === id ? { ...entry, role: entry.role === "user" ? "assistant" : "user" } : entry,
      ),
    );
  };

  const moveMessage = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= messages.length) return;
    setSubmitError(null);
    setMessages((current) => {
      const next = [...current];
      const moved = next[index];
      const target = next[nextIndex];
      if (!moved || !target) return current;
      next[index] = target;
      next[nextIndex] = moved;
      return next;
    });
  };

  const deleteMessage = (id: string) => {
    setSubmitError(null);
    setMessages((current) => current.filter((entry) => entry.id !== id));
  };

  const truncateAfter = (index: number) => {
    setSubmitError(null);
    setMessages((current) => current.slice(0, index + 1));
  };

  const insertMessageAt = (index: number, role: ForkEditMessageRole) => {
    setSubmitError(null);
    const addedId = `added-${++addedCounterRef.current}`;
    const nextEntry: EditableTranscriptMessage = {
      id: addedId,
      sourceItemId: null,
      role,
      text: "",
      originalText: "",
      originalRole: role,
      createdAt: new Date().toISOString(),
      sourceKind: "added",
    };
    setMessages((current) => [...current.slice(0, index), nextEntry, ...current.slice(index)]);
  };

  const resetChanges = () => {
    setSubmitError(null);
    setTitle(defaultEditedTitle(sourceTitle));
    setMessages(initialMessages);
  };

  const emptyCount = messages.filter((entry) => entry.text.trim().length === 0).length;
  const hasMessageChanges =
    messages.length !== initialMessages.length ||
    messages.some((entry, index) => {
      const original = initialMessages[index];
      return (
        original === undefined ||
        entry.id !== original.id ||
        entry.role !== original.role ||
        entry.text !== original.text
      );
    });
  const hasChanges = hasMessageChanges || title !== defaultEditedTitle(sourceTitle);
  const estimatedBytes = estimatePayloadBytes(messages);
  const overDefaultBudget = estimatedBytes > DEFAULT_HANDOFF_WARN_BYTES;
  const canSubmit = !loading && !submitting && messages.length > 0 && emptyCount === 0;

  const submitEditedFork = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    const targetThreadId = newThreadId();
    const targetThreadRef: ScopedThreadRef = scopeThreadRef(
      threadRef.environmentId,
      targetThreadId,
    );
    const trimmedTitle = title.trim();
    const result = await editThreadFork({
      environmentId: threadRef.environmentId,
      input: {
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        ...(trimmedTitle.length === 0 ? {} : { title: trimmedTitle }),
        messages: messages.map((entry) => ({
          role: entry.role,
          text: entry.text,
          createdAt: entry.createdAt,
        })),
      },
    });
    if (result._tag === "Failure") {
      setSubmitting(false);
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      setSubmitError(
        thrownErrorMessage(error, resolveMessage) ?? gt`Could not create the edited fork.`,
      );
      return;
    }

    const ready = await waitForThreadShell(targetThreadRef);
    setSubmitting(false);
    onClose();
    if (!ready) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Edited fork created`,
          description: gt`Open the new thread from the sidebar once it finishes syncing.`,
        }),
      );
      return;
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>
            <T>Edit & fork conversation</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Edit, delete, reorder, or add requests and responses. This creates a new thread whose
              first turn sends the edited history into a fresh provider session.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <Spinner />
              <span>
                <T>Loading conversation…</T>
              </span>
            </div>
          ) : loadError !== null ? (
            <div className="flex flex-col items-start gap-3 py-6">
              <p className="text-sm text-destructive-foreground">
                {thrownErrorMessage(loadError, resolveMessage) ??
                  gt`Could not load conversation history.`}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                <T>Retry</T>
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="edit-as-fork-title"
                  className="text-xs font-medium text-muted-foreground"
                >
                  <T>New thread title</T>
                </label>
                <Input
                  id="edit-as-fork-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  disabled={submitting}
                  placeholder={gt`Thread title`}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    <T>
                      <Plural
                        n={messages.length}
                        one={
                          <>
                            <Var>{messages.length}</Var> message
                          </>
                        }
                      >
                        <Var>{messages.length}</Var> messages
                      </Plural>{" "}
                      · ~<Var>{formatKilobytes(estimatedBytes)}</Var>
                    </T>
                  </span>
                  {omittedActivityCount > 0 ? (
                    <span>
                      <T>
                        (
                        <Plural
                          n={omittedActivityCount}
                          one={
                            <>
                              <Var>{omittedActivityCount}</Var> tool/command item
                            </>
                          }
                        >
                          <Var>{omittedActivityCount}</Var> tool/command items
                        </Plural>{" "}
                        not carried)
                      </T>
                    </span>
                  ) : null}
                  {overDefaultBudget ? (
                    <Badge size="sm" variant="warning">
                      <T>Over ~64 KB default handoff cap</T>
                    </Badge>
                  ) : null}
                </div>
                {hasChanges ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={submitting}
                    onClick={resetChanges}
                  >
                    <RotateCcwIcon className="size-3" />
                    <T>Reset edits</T>
                  </Button>
                ) : null}
              </div>

              {messages.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  <T>No messages left. Add at least one request or response to create a fork.</T>
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {messages.map((entry, index) => {
                    const isFocused =
                      focusItemId !== undefined && entry.sourceItemId === focusItemId;
                    const isEdited =
                      entry.sourceKind !== "added" &&
                      (entry.text !== entry.originalText || entry.role !== entry.originalRole);
                    const isEmpty = entry.text.trim().length === 0;
                    const nextInsertRole: ForkEditMessageRole =
                      entry.role === "user" ? "assistant" : "user";

                    return (
                      <div
                        key={entry.id}
                        ref={
                          isFocused
                            ? (node) => {
                                if (node !== null && !scrolledFocusRef.current) {
                                  scrolledFocusRef.current = true;
                                  node.scrollIntoView({ block: "center" });
                                }
                              }
                            : undefined
                        }
                        className={cn(
                          "flex flex-col gap-2 rounded-lg border border-border bg-card/60 p-3",
                          isFocused && "ring-2 ring-ring",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs text-muted-foreground tabular-nums">
                              #{index + 1}
                            </span>
                            <Button
                              type="button"
                              size="xs"
                              variant={entry.role === "user" ? "secondary" : "outline"}
                              disabled={submitting}
                              onClick={() => toggleMessageRole(entry.id)}
                              aria-label={gt`Switch message role`}
                            >
                              {entry.role === "user" ? <T>User</T> : <T>Assistant</T>}
                            </Button>
                            {entry.sourceKind === "proposed_plan" ? (
                              <Badge size="sm" variant="secondary">
                                <T>Plan</T>
                              </Badge>
                            ) : null}
                            {entry.sourceKind === "added" ? (
                              <Badge size="sm" variant="success">
                                <T>Added</T>
                              </Badge>
                            ) : isEdited ? (
                              <Badge size="sm" variant="info">
                                <T>Edited</T>
                              </Badge>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-0.5">
                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={submitting || index === 0}
                                  onClick={() => moveMessage(index, -1)}
                                  aria-label={gt`Move up`}
                                />
                              }
                              label={<T>Move up</T>}
                            >
                              <ArrowUpIcon className="size-3.5" />
                            </SharedTooltipTrigger>

                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={submitting || index === messages.length - 1}
                                  onClick={() => moveMessage(index, 1)}
                                  aria-label={gt`Move down`}
                                />
                              }
                              label={<T>Move down</T>}
                            >
                              <ArrowDownIcon className="size-3.5" />
                            </SharedTooltipTrigger>

                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={submitting}
                                  onClick={() => insertMessageAt(index + 1, nextInsertRole)}
                                  aria-label={gt`Insert message below`}
                                />
                              }
                              label={<T>Insert message below</T>}
                            >
                              <PlusIcon className="size-3.5" />
                            </SharedTooltipTrigger>

                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={submitting || index === messages.length - 1}
                                  onClick={() => truncateAfter(index)}
                                  aria-label={gt`Keep only up to here`}
                                />
                              }
                              label={<T>Keep only up to here</T>}
                            >
                              <ScissorsIcon className="size-3.5" />
                            </SharedTooltipTrigger>

                            <SharedTooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost-destructive"
                                  disabled={submitting}
                                  onClick={() => deleteMessage(entry.id)}
                                  aria-label={gt`Delete message`}
                                />
                              }
                              label={<T>Delete message</T>}
                            >
                              <Trash2Icon className="size-3.5" />
                            </SharedTooltipTrigger>
                          </div>
                        </div>

                        <Textarea
                          size="sm"
                          rows={3}
                          value={entry.text}
                          aria-invalid={isEmpty || undefined}
                          disabled={submitting}
                          onChange={(event) => updateMessageText(entry.id, event.target.value)}
                          placeholder={
                            entry.role === "user"
                              ? gt`User request text…`
                              : gt`Assistant response text…`
                          }
                        />
                        {isEmpty ? (
                          <p className="text-xs text-destructive-foreground">
                            <T>Fill in text or delete this message before forking.</T>
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting}
                  onClick={() => insertMessageAt(messages.length, "user")}
                >
                  <PlusIcon className="size-3.5" />
                  <T>Add request</T>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting}
                  onClick={() => insertMessageAt(messages.length, "assistant")}
                >
                  <PlusIcon className="size-3.5" />
                  <T>Add response</T>
                </Button>
              </div>

              {submitError !== null ? (
                <p className="text-sm text-destructive-foreground">{submitError}</p>
              ) : null}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            variant="default"
            disabled={!canSubmit}
            onClick={() => void submitEditedFork()}
          >
            {submitting ? <Spinner /> : <GitForkIcon className="size-3.5" />}
            <T>Create edited fork</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
