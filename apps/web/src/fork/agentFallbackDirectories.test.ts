import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts/filesystem";
import {
  agentDelegateWorktrees,
  agentWorkingDirectories,
  findAgentReplyFile,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentReferencedPathDirectories,
  agentReferencedThreadWorktrees,
  buildAgentFallbackDirectoryGroups,
  type FallbackProjectedItem,
  type FallbackThreadShell,
  type FallbackTurnItem,
} from "./agentFallbackDirectories";

const ENV_ID = EnvironmentId.make("env-local");
const OTHER_ENV_ID = EnvironmentId.make("env-remote");
const SOURCE_THREAD_ID = ThreadId.make("7e9548b7-41af-4ac8-894d-74f4389f2bcc");
const SCRATCH_ROOT = "/Users/x/.t3-private/scratch";
const CURRENT_SCRATCH = `${SCRATCH_ROOT}/2026-12-19-canvas-t3-context-v1-thread-00fd9a70`;
const OTHER_SCRATCH = `${SCRATCH_ROOT}/2026-12-15-canvas-vuln`;
const HOME_DIR = "/Users/x";

const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, day));

type TestProjectedItem = FallbackProjectedItem & {
  readonly item: FallbackTurnItem & { readonly completedAt: DateTime.Utc | null };
};

function project(
  id: string,
  item: FallbackTurnItem,
  sourceThreadId: ThreadId = SOURCE_THREAD_ID,
): TestProjectedItem {
  return {
    sourceThreadId,
    sourceItemId: TurnItemId.make(id),
    item: {
      ...item,
      completedAt: at(19),
    },
  };
}

function commandItem(id: string, input: string): TestProjectedItem {
  return project(id, { type: "command_execution", input });
}

function assistantItem(id: string): TestProjectedItem {
  return project(id, { type: "assistant_message" });
}

function threadShell(
  id: string,
  worktreePath: string | null,
  overrides: Partial<FallbackThreadShell> = {},
): FallbackThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    worktreePath,
    createdAt: at(15),
    forkedFrom: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    ...overrides,
  };
}

describe("agentReferencedPathDirectories", () => {
  it("resolves cross-scratch relative link with repeated folder prefix from shell variable command", async () => {
    const command = commandItem(
      "cmd-1",
      `A="${OTHER_SCRATCH}/archive-final"; sed -n '1,120p' "$A/phase1/VerifiedExploitSet_wo-96_sess-218/poc/unauth_rce/canvas-http-dig-shell-unauth-rce/poc.py"`,
    );
    const reply = assistantItem("reply-1");
    const items = [command, reply];

    const visited = agentWorkingDirectories(items, reply, CURRENT_SCRATCH);
    expect(visited).toEqual([]);

    const referenced = agentReferencedPathDirectories(
      items,
      reply,
      CURRENT_SCRATCH,
      [CURRENT_SCRATCH, ...visited],
      { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    );
    expect(referenced).toEqual([`${OTHER_SCRATCH}/archive-final`, OTHER_SCRATCH]);

    const relativeLink =
      "archive-final/phase1/VerifiedExploitSet_wo-96_sess-218/poc/unauth_rce/canvas-http-dig-shell-unauth-rce/poc.py";
    const realFile = `${OTHER_SCRATCH}/${relativeLink}`;
    const existingFiles = new Set([realFile]);

    const loadThreads = vi.fn(async () => []);
    const groups = buildAgentFallbackDirectoryGroups({
      items,
      reply,
      workspaceRoot: CURRENT_SCRATCH,
      environmentId: ENV_ID,
      visited,
      loadDelegates: (exclude, threads) => agentDelegateWorktrees(items, reply, exclude, threads),
      loadEnvironmentThreads: loadThreads,
      options: { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    });

    const resolved = await findAgentReplyFile(
      relativeLink,
      groups,
      async (roots) =>
        roots
          .map((root) => resolveWorkspaceFilePath(relativeLink, root))
          .find((candidate) => existingFiles.has(candidate)) ?? null,
      async (root) => ({ root, entries: [] }),
    );

    expect(resolved).toBe(realFile);
    expect(loadThreads).not.toHaveBeenCalled();
  });

  it("extracts paths from file_change, dynamic_tool, file_search, shell -lc, and user context, prioritizing scratch root", () => {
    const deepPoc = `${OTHER_SCRATCH}/archive-final/phase1/VerifiedExploitSet_wo-96_sess-218/poc/unauth_rce/canvas-http-dig-shell-unauth-rce/poc.py`;
    const items: Array<TestProjectedItem> = [
      project("user-1", {
        type: "user_message",
        text: "check files",
        context: {
          records: [
            {
              kind: "mention",
              path: "/Users/x/work/alpha/docs/notes.md",
            },
          ],
        },
      }),
      project("search-1", {
        type: "file_search",
        results: [{ fileName: "/Users/x/work/beta/src/helper.ts" }],
      }),
      project("tool-1", {
        type: "dynamic_tool",
        input: { file_path: deepPoc },
      }),
      project("change-1", {
        type: "file_change",
        fileName: "/Users/x/work/gamma/pkg/index.ts",
      }),
      commandItem("cmd-wrapped", `zsh -lc 'cat "/Users/x/work/delta/out.log"'`),
      assistantItem("reply-1"),
      commandItem("cmd-after", `cat "/Users/x/work/future/ignored.txt"`),
    ];
    const reply = items[5]!;

    const dirs = agentReferencedPathDirectories(items, reply, CURRENT_SCRATCH, [CURRENT_SCRATCH], {
      homeDirectory: HOME_DIR,
      scratchWorkspaceRoot: SCRATCH_ROOT,
    });

    expect(dirs).toContain("/Users/x/work/delta");
    expect(dirs).toContain("/Users/x/work/gamma/pkg");
    expect(dirs).toContain(OTHER_SCRATCH);
    expect(dirs).toContain(
      `${OTHER_SCRATCH}/archive-final/phase1/VerifiedExploitSet_wo-96_sess-218/poc/unauth_rce/canvas-http-dig-shell-unauth-rce`,
    );
    expect(dirs).toContain("/Users/x/work/beta/src");
    expect(dirs).toContain("/Users/x/work/alpha/docs");
    expect(dirs.some((dir) => dir.includes("/future"))).toBe(false);
    expect(dirs).not.toContain(deepPoc);
    expect(dirs).not.toContain("/Users/x/work/delta/out.log");
  });

  it("enforces safe ancestor floors and rejects unsafe, network, URL, heredoc, and metacharacter paths", () => {
    const items: Array<TestProjectedItem> = [
      commandItem(
        "cmd-unsafe",
        [
          "PATH=/usr/local/bin:/opt/homebrew/bin",
          "cat /dev/null /proc/cpuinfo /sys/class/net",
          "curl https://example.com/a/b/c.py",
          "ls //server/share/dir",
          'echo "$HOME/secret/file.py" "/Users/x/work/$(whoami)/a.py" "/Users/x/work/../etc/passwd"',
          "cat /tmp/foo.txt",
          `cat "${OTHER_SCRATCH}/a.py"`,
          "cat <<'EOF'\n/Users/x/work/heredoc-ignored/file.py\nEOF",
        ].join("\n"),
      ),
      assistantItem("reply-1"),
    ];

    const dirs = agentReferencedPathDirectories(
      items,
      items[1]!,
      CURRENT_SCRATCH,
      [CURRENT_SCRATCH],
      { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    );

    expect(dirs).toEqual([OTHER_SCRATCH]);
    expect(dirs).not.toContain(SCRATCH_ROOT);
    expect(dirs).not.toContain("/Users/x/.t3-private");
    expect(dirs).not.toContain(HOME_DIR);
    expect(dirs).not.toContain("/Users");
    expect(dirs).not.toContain("/");
    expect(dirs).not.toContain("/tmp");
    expect(dirs.some((dir) => dir.includes("heredoc-ignored"))).toBe(false);
  });

  it("deduplicates against excluded directories and caps output at FILESYSTEM_METADATA_BATCH_LIMIT", () => {
    const commands = Array.from({ length: 80 }, (_, index) =>
      commandItem(`cmd-${index}`, `ls "/Users/x/work/dir-${index}/sub"`),
    );
    const reply = assistantItem("reply-cap");
    const dirs = agentReferencedPathDirectories(
      [...commands, reply],
      reply,
      CURRENT_SCRATCH,
      [CURRENT_SCRATCH, "/Users/x/work/dir-79/sub/"],
      { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    );

    expect(dirs.length).toBe(FILESYSTEM_METADATA_BATCH_LIMIT);
    expect(dirs).not.toContain("/Users/x/work/dir-79/sub");
    expect(new Set(dirs).size).toBe(dirs.length);
  });
});

describe("agentReferencedThreadWorktrees", () => {
  it("resolves worktreePath from structured composer thread context, text links, and lineage", async () => {
    const referencedId = ThreadId.make("11111111-1111-1111-1111-111111111111");
    const textLinkedId = ThreadId.make("22222222-2222-2222-2222-222222222222");
    const remoteThreadId = ThreadId.make("33333333-3333-3333-3333-333333333333");
    const parentThreadId = ThreadId.make("44444444-4444-4444-4444-444444444444");

    const userMsg = project("user-ctx", {
      type: "user_message",
      text: `See [Canvas](t3-thread://v2/${ENV_ID}/${textLinkedId}) and [Remote](t3-thread://v2/${OTHER_ENV_ID}/${remoteThreadId})`,
      context: {
        records: [
          {
            kind: "thread",
            environmentId: ENV_ID,
            threadId: referencedId,
          },
          {
            kind: "thread",
            environmentId: OTHER_ENV_ID,
            threadId: remoteThreadId,
          },
        ],
      },
    });
    const reply = assistantItem("reply-ctx");
    const items = [userMsg, reply];

    const threads: Array<FallbackThreadShell> = [
      threadShell(referencedId, OTHER_SCRATCH),
      threadShell(textLinkedId, `${SCRATCH_ROOT}/2026-12-16-text-linked`),
      threadShell(remoteThreadId, `${SCRATCH_ROOT}/should-not-match-remote-env`),
      threadShell(parentThreadId, `${SCRATCH_ROOT}/2026-12-14-parent`),
    ];

    const currentShell = {
      id: SOURCE_THREAD_ID,
      forkedFrom: {
        type: "run" as const,
        threadId: parentThreadId,
        runId: RunId.make("run-1"),
      },
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: SOURCE_THREAD_ID,
      },
    };

    const worktrees = agentReferencedThreadWorktrees(
      items,
      reply,
      ENV_ID,
      [CURRENT_SCRATCH],
      threads,
      currentShell,
    );

    expect(worktrees).toEqual([
      OTHER_SCRATCH,
      `${SCRATCH_ROOT}/2026-12-16-text-linked`,
      `${SCRATCH_ROOT}/2026-12-14-parent`,
    ]);

    const loadThreads = vi.fn(async () => threads);
    const groups = buildAgentFallbackDirectoryGroups({
      items,
      reply,
      workspaceRoot: CURRENT_SCRATCH,
      environmentId: ENV_ID,
      visited: [],
      loadDelegates: (exclude, loaded) => agentDelegateWorktrees(items, reply, exclude, loaded),
      loadEnvironmentThreads: loadThreads,
      currentThreadShell: currentShell,
      options: { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    });

    const target = "archive-final/phase1/poc.py";
    const found = await findAgentReplyFile(
      target,
      groups,
      async (roots) =>
        roots
          .map((root) => resolveWorkspaceFilePath(target, root))
          .find((candidate) => candidate === `${OTHER_SCRATCH}/${target}`) ?? null,
      async (root) => ({ root, entries: [] }),
    );

    expect(found).toBe(`${OTHER_SCRATCH}/${target}`);
    expect(loadThreads).toHaveBeenCalledTimes(1);
  });

  it("extracts threadId from raw <t3_context> text, response subagents, and parent dir after cd into subfolder", () => {
    const contextThreadId = ThreadId.make("55555555-5555-5555-5555-555555555555");
    const subagentThreadId = ThreadId.make("66666666-6666-6666-6666-666666666666");

    const userMsg = project("user-raw-ctx", {
      type: "user_message",
      text: `<t3_context>\n<context kind="thread">\ntitle: Old Scratch\nthreadId: ${contextThreadId}\nenvironmentId: ${ENV_ID}\n</context>\n</t3_context>`,
      context: {
        records: [
          {
            kind: "response",
            citation: { environmentId: ENV_ID, threadId: SOURCE_THREAD_ID },
            subagents: [{ threadId: subagentThreadId }],
          },
        ],
      },
    });
    const cdCmd = commandItem("cmd-cd", `cd "${OTHER_SCRATCH}/archive-final" && ls`);
    const reply = assistantItem("reply-raw");
    const items = [userMsg, cdCmd, reply];

    const visited = agentWorkingDirectories(items, reply, CURRENT_SCRATCH);
    expect(visited).toEqual([`${OTHER_SCRATCH}/archive-final`]);

    // G2 skips already-visited subfolder but still surfaces the safe parent scratch root.
    const referenced = agentReferencedPathDirectories(
      items,
      reply,
      CURRENT_SCRATCH,
      [CURRENT_SCRATCH, ...visited],
      { homeDirectory: HOME_DIR, scratchWorkspaceRoot: SCRATCH_ROOT },
    );
    expect(referenced).toEqual([OTHER_SCRATCH]);

    const worktrees = agentReferencedThreadWorktrees(
      items,
      reply,
      ENV_ID,
      [CURRENT_SCRATCH],
      [
        threadShell(contextThreadId, `${SCRATCH_ROOT}/2026-12-12-raw-context`),
        threadShell(subagentThreadId, `${SCRATCH_ROOT}/2026-12-13-subagent`),
      ],
    );
    expect(worktrees).toEqual([
      `${SCRATCH_ROOT}/2026-12-13-subagent`,
      `${SCRATCH_ROOT}/2026-12-12-raw-context`,
    ]);
  });
});
