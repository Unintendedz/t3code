import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
  type AgentDirectoryGroup,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readEnvironmentThreadsWithFamily,
  readThreadShell,
  readThreadTurnItems,
} from "../state/entities";
import { serverEnvironment } from "../state/server";
import { buildAgentFallbackDirectoryGroups } from "./agentFallbackDirectories";

export function resolveAssistantAgentDirectoryGroups(
  threadRef: ScopedThreadRef | null,
  reply: ThreadStructureVisibleTurnItem | undefined,
  markdownCwd: string | undefined,
): {
  readonly worked: ReadonlyArray<AgentDirectoryGroup>;
  readonly git?: AgentDirectoryGroup;
} {
  if (!threadRef || !reply || !markdownCwd) return { worked: [] };
  const items = readThreadTurnItems(threadRef);
  const visited = agentWorkingDirectories(items, reply, markdownCwd);
  const serverConfig = appAtomRegistry.get(
    serverEnvironment.configValueAtom(threadRef.environmentId),
  );
  return {
    git: () => agentGitDirectories(items, reply, markdownCwd, [markdownCwd, ...visited]),
    worked: buildAgentFallbackDirectoryGroups({
      items,
      reply,
      workspaceRoot: markdownCwd,
      environmentId: threadRef.environmentId,
      visited,
      loadDelegates: (exclude, threads) => agentDelegateWorktrees(items, reply, exclude, threads),
      loadEnvironmentThreads: () =>
        readEnvironmentThreadsWithFamily(threadRef.environmentId, reply.sourceThreadId),
      currentThreadShell: readThreadShell(threadRef),
      options: {
        homeDirectory: serverConfig?.homeDirectory,
        scratchWorkspaceRoot: serverConfig?.scratchWorkspaceRoot,
      },
    }),
  };
}
