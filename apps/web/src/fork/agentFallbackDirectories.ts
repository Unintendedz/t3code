import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts/filesystem";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type AgentDirectoryGroup } from "@t3tools/client-runtime/workspace-basename-lookup";
import { expandHomePath } from "@t3tools/shared/fileLinks";
import { isAbsolutePath, isNetworkPath, isWindowsAbsolutePath } from "@t3tools/shared/path";

const MAX_ANCESTOR_STEPS = 6;
const MAX_SHELL_UNWRAP_DEPTH = 2;
const MAX_TOOL_INPUT_DEPTH = 2;
const MAX_FILE_SEARCH_RESULTS = 16;
const MAX_TOOL_PATH_ARRAY_ITEMS = 16;

const SHELL_TOKEN = /(?<![^\s;&|()])#[^\n]*|"[^"]*"|'[^']*'|[;&|()\n]|[ \t]+|[^\s;&|()"']+/g;
const SHELL_NAME = /(?:^|\/)(?:ba|z|da|k|mk|a)?sh$/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHELL_METACHAR = /[$`*?[\]{}"'<>|;]/;
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/;
const FLAG_ASSIGNMENT = /^--?[A-Za-z0-9][A-Za-z0-9_-]*=(.+)$/;
const REDIRECTION_PREFIX = /^[0-9]*[<>]+(.+)$/;
const IGNORED_ENV_VARS = new Set([
  "PATH",
  "MANPATH",
  "INFOPATH",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "NODE_PATH",
  "PYTHONPATH",
  "GOPATH",
  "CLASSPATH",
]);

const POSIX_PSEUDO_FS_PREFIXES = ["/dev", "/proc", "/sys"] as const;
const POSIX_UNSAFE_ROOTS = new Set([
  "/",
  "/Users",
  "/home",
  "/tmp",
  "/private",
  "/private/tmp",
  "/var",
  "/private/var",
  "/etc",
  "/private/etc",
  "/opt",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/System",
  "/Library",
  "/Applications",
  "/Volumes",
  "/mnt",
  "/media",
  "/root",
]);
const WINDOWS_UNSAFE_ROOTS = new Set([
  "users",
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "temp",
]);

const KNOWN_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyw",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "json",
  "jsonc",
  "jsonl",
  "ndjson",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "md",
  "mdx",
  "txt",
  "csv",
  "tsv",
  "log",
  "lock",
  "diff",
  "patch",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "mp4",
  "mov",
  "wav",
  "mp3",
  "zip",
  "tar",
  "gz",
  "tgz",
  "wasm",
  "sqlite",
  "db",
]);

const TOOL_FILE_KEYS = new Set([
  "file_path",
  "filePath",
  "targetFile",
  "target_file",
  "TargetFile",
  "sourcePath",
  "old_path",
  "new_path",
  "oldPath",
  "newPath",
]);

const TOOL_DIR_KEYS = new Set([
  "cwd",
  "directory",
  "dir",
  "dir_path",
  "dirPath",
  "workdir",
  "workingDirectory",
  "working_directory",
  "root",
  "rootDir",
  "workspaceRoot",
  "searchPath",
  "SearchDirectory",
]);

const TOOL_AUTO_PATH_KEYS = new Set([
  "path",
  "Path",
  "target",
  "AbsolutePath",
  "absolutePath",
  "paths",
  "Paths",
]);

const THREAD_LINK_PATTERN = /t3-thread:\/\/v2\/([^/\s)>\]"']+)\/([^/\s)>?#\]"']+)/g;
const T3_CONTEXT_BLOCK_PATTERN = /<t3_context\b[^>]*>([\s\S]*?)<\/t3_context>/gi;
const CONTEXT_ENTRY_PATTERN = /<context\b[^>]*>([\s\S]*?)<\/context>/gi;

type PathHint = "file" | "dir" | "auto";

interface ExtractedPath {
  readonly raw: string;
  readonly hint: PathHint;
}

export interface FallbackDirectoryOptions {
  readonly homeDirectory?: string | null | undefined;
  readonly scratchWorkspaceRoot?: string | null | undefined;
}

export interface TimelineItemRef {
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
}

export interface FallbackTurnItem {
  readonly type: string;
  readonly input?: unknown;
  readonly fileName?: string | undefined;
  readonly changes?:
    | ReadonlyArray<{
        readonly path: string;
        readonly oldPath?: string | undefined;
      }>
    | undefined;
  readonly results?: ReadonlyArray<unknown> | undefined;
  readonly viewedImagePath?: string | undefined;
  readonly text?: string | undefined;
  readonly context?:
    | {
        readonly records: ReadonlyArray<{
          readonly kind: string;
          readonly path?: string | undefined;
          readonly filePath?: string | undefined;
          readonly environmentId?: string | undefined;
          readonly threadId?: string | undefined;
          readonly citation?:
            | {
                readonly environmentId: string;
                readonly threadId: string;
              }
            | undefined;
          readonly subagents?:
            | ReadonlyArray<{
                readonly threadId: string;
                readonly environmentId?: string | undefined;
              }>
            | undefined;
        }>;
      }
    | undefined;
}

export interface FallbackProjectedItem extends TimelineItemRef {
  readonly item: FallbackTurnItem;
}

export type FallbackThreadShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "forkedFrom" | "worktreePath" | "createdAt"
>;

export function fallbackDirectoryKey(path: string): string {
  if (isWindowsAbsolutePath(path)) {
    const normalized = path.replaceAll("/", "\\");
    return /^[A-Za-z]:\\+$/.test(normalized)
      ? `${normalized.slice(0, 2)}\\`
      : normalized.replace(/\\+$/, "");
  }
  return /^\/+$/.test(path) ? "/" : path.replace(/\/+$/, "");
}

function parentDirectory(normalized: string): string | null {
  if (isWindowsAbsolutePath(normalized)) {
    if (/^[A-Za-z]:\\?$/.test(normalized)) return null;
    const index = normalized.lastIndexOf("\\");
    if (index <= 2) return `${normalized.slice(0, 2)}\\`;
    return normalized.slice(0, index);
  }
  if (normalized === "/") return null;
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "/";
  return normalized.slice(0, index);
}

function isInsideDirectory(parentKey: string, candidateKey: string): boolean {
  if (isWindowsAbsolutePath(parentKey)) {
    if (!isWindowsAbsolutePath(candidateKey)) return false;
    const p = parentKey.toLowerCase();
    const c = candidateKey.toLowerCase();
    const prefix = p.endsWith("\\") ? p : `${p}\\`;
    return c.startsWith(prefix);
  }
  const prefix = parentKey === "/" ? "/" : `${parentKey}/`;
  return candidateKey.startsWith(prefix);
}

function scratchThreadRootFor(pathKey: string, scratchRootKey: string | null): string | null {
  if (scratchRootKey === null || !isInsideDirectory(scratchRootKey, pathKey)) return null;
  const sep = isWindowsAbsolutePath(scratchRootKey) ? "\\" : "/";
  const prefix = scratchRootKey.endsWith(sep) ? scratchRootKey : `${scratchRootKey}${sep}`;
  const rest = pathKey.slice(prefix.length);
  const slashIndex = rest.indexOf(sep);
  const slug = slashIndex < 0 ? rest : rest.slice(0, slashIndex);
  return slug.length > 0 ? `${prefix}${slug}` : null;
}

function inferNormalizedHome(
  workspaceRoot: string,
  homeDirectory: string | null | undefined,
): string | null {
  const raw = homeDirectory?.trim();
  if (raw && isAbsolutePath(raw)) return fallbackDirectoryKey(raw);
  const inferred = expandHomePath("~/", workspaceRoot);
  return inferred ? fallbackDirectoryKey(inferred) : null;
}

function isSafeCandidateDirectory(
  candidateKey: string,
  homeKey: string | null,
  scratchRootKey: string | null,
): boolean {
  if (isWindowsAbsolutePath(candidateKey)) {
    if (/^[A-Za-z]:\\?$/.test(candidateKey)) return false;
    if (/^[A-Za-z]:\\Users\\[^\\]+$/i.test(candidateKey)) return false;
    const withoutDrive = candidateKey.slice(3).toLowerCase();
    if (WINDOWS_UNSAFE_ROOTS.has(withoutDrive)) return false;
    if (homeKey !== null && candidateKey.toLowerCase() === homeKey.toLowerCase()) return false;
    if (scratchRootKey !== null) {
      if (candidateKey.toLowerCase() === scratchRootKey.toLowerCase()) return false;
      if (isInsideDirectory(candidateKey, scratchRootKey)) return false;
    }
    return true;
  }

  if (POSIX_UNSAFE_ROOTS.has(candidateKey)) return false;
  if (/^\/(?:Users|home)\/[^/]+$/.test(candidateKey)) return false;
  for (const prefix of POSIX_PSEUDO_FS_PREFIXES) {
    if (candidateKey === prefix || candidateKey.startsWith(`${prefix}/`)) return false;
  }
  if (homeKey !== null && candidateKey === homeKey) return false;
  if (scratchRootKey !== null) {
    if (candidateKey === scratchRootKey) return false;
    if (isInsideDirectory(candidateKey, scratchRootKey)) return false;
  }
  return true;
}

function looksLikeFilePath(normalizedPath: string): boolean {
  const sepIndex = Math.max(normalizedPath.lastIndexOf("/"), normalizedPath.lastIndexOf("\\"));
  const base = sepIndex >= 0 ? normalizedPath.slice(sepIndex + 1) : normalizedPath;
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === base.length - 1) return false;
  return KNOWN_FILE_EXTENSIONS.has(base.slice(dotIndex + 1).toLowerCase());
}

function sanitizeLiteralPath(
  raw: string,
  workspaceRoot: string,
  homeDirectory: string | null | undefined,
): { readonly normalized: string; readonly trailingSeparator: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  const quoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2);
  let value = quoted ? trimmed.slice(1, -1) : trimmed;
  if (!value || URL_SCHEME.test(value)) return null;

  if (!quoted) {
    const isHome =
      value.startsWith("~/") || (isWindowsAbsolutePath(workspaceRoot) && value.startsWith("~\\"));
    if (isHome) {
      const expanded = expandHomePath(value, workspaceRoot, homeDirectory ?? undefined);
      if (!expanded) return null;
      value = expanded;
    }
  }

  if (!isAbsolutePath(value) || SHELL_METACHAR.test(value) || isNetworkPath(value)) return null;
  const windows = isWindowsAbsolutePath(value);
  if (!windows && value.includes("\\")) return null;

  const trailingSeparator = windows
    ? value.endsWith("\\") || value.endsWith("/")
    : value.endsWith("/");

  const collapsed = windows
    ? value.replaceAll("/", "\\").replace(/\\{2,}/g, "\\")
    : value.replace(/\/{2,}/g, "/");
  const segments = collapsed.split(windows ? "\\" : "/");
  // Reject traversal segments instead of resolving them syntactically across potential symlinks.
  if (segments.some((segment) => segment === ".." || segment === ".")) return null;

  const normalized = fallbackDirectoryKey(collapsed);
  if (!windows) {
    for (const prefix of POSIX_PSEUDO_FS_PREFIXES) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return null;
    }
  }
  return { normalized, trailingSeparator };
}

function collectCommandWordPaths(
  words: ReadonlyArray<string>,
  out: Array<ExtractedPath>,
  depth: number,
): void {
  const [name = "", ...rest] = words;
  if (depth < MAX_SHELL_UNWRAP_DEPTH && SHELL_NAME.test(name)) {
    const endOfOptions = rest.indexOf("--");
    const options = endOfOptions < 0 ? rest : rest.slice(0, endOfOptions);
    const flag = options.findIndex((word) => /^-[a-np-zA-NP-Z]*c[a-np-zA-NP-Z]*$/.test(word));
    const inner = flag < 0 ? undefined : rest[rest[flag + 1] === "--" ? flag + 2 : flag + 1];
    if (inner !== undefined && /^(["']).*\1$/s.test(inner)) {
      extractCommandPaths(inner.slice(1, -1), out, depth + 1);
      return;
    }
  }

  for (const word of words) {
    let candidate = word;
    const envMatch = ENV_ASSIGNMENT.exec(candidate);
    if (envMatch) {
      if (IGNORED_ENV_VARS.has(envMatch[1]!)) continue;
      candidate = envMatch[2]!;
    } else {
      const flagMatch = FLAG_ASSIGNMENT.exec(candidate);
      if (flagMatch) {
        candidate = flagMatch[1]!;
      } else {
        const redirMatch = REDIRECTION_PREFIX.exec(candidate);
        if (redirMatch) candidate = redirMatch[1]!;
      }
    }
    if (candidate.length > 0) {
      out.push({ raw: candidate, hint: "auto" });
    }
  }
}

function extractCommandPaths(script: string, out: Array<ExtractedPath>, depth = 0): void {
  let words: Array<string> = [];
  let wordOpen = false;
  const endCommand = () => {
    if (words.length > 0) collectCommandWordPaths(words, out, depth);
    words = [];
    wordOpen = false;
  };
  for (const [token] of script.matchAll(SHELL_TOKEN)) {
    // Stop before heredoc data bodies so embedded snippets are not parsed as shell commands.
    if (!/^["'#]/.test(token) && /(?<!<)<<(?!<)/.test(token)) break;
    if (/^[;&|()\n]/.test(token)) endCommand();
    else if (/^[ \t]/.test(token) || (!wordOpen && token.startsWith("#"))) wordOpen = false;
    else if (wordOpen) words[words.length - 1] += token;
    else {
      words.push(token);
      wordOpen = true;
    }
  }
  endCommand();
}

function extractDynamicToolInputPaths(value: unknown, out: Array<ExtractedPath>, depth = 0): void {
  if (
    depth > MAX_TOOL_INPUT_DEPTH ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return;
  }
  for (const [key, fieldValue] of Object.entries(value)) {
    const hint: PathHint | null = TOOL_FILE_KEYS.has(key)
      ? "file"
      : TOOL_DIR_KEYS.has(key)
        ? "dir"
        : TOOL_AUTO_PATH_KEYS.has(key)
          ? "auto"
          : null;
    if (hint !== null) {
      if (typeof fieldValue === "string") {
        out.push({ raw: fieldValue, hint });
      } else if (Array.isArray(fieldValue)) {
        for (const entry of fieldValue.slice(0, MAX_TOOL_PATH_ARRAY_ITEMS)) {
          if (typeof entry === "string") out.push({ raw: entry, hint });
        }
      }
      continue;
    }
    if (fieldValue !== null && typeof fieldValue === "object" && !Array.isArray(fieldValue)) {
      extractDynamicToolInputPaths(fieldValue, out, depth + 1);
    }
  }
}

function extractItemPaths(item: FallbackTurnItem): Array<ExtractedPath> {
  const extracted: Array<ExtractedPath> = [];
  switch (item.type) {
    case "command_execution":
      if (typeof item.input === "string") {
        extractCommandPaths(item.input, extracted);
      }
      return extracted.reverse();
    case "file_change":
      if (item.changes) {
        for (let index = item.changes.length - 1; index >= 0; index--) {
          const change = item.changes[index];
          if (!change) continue;
          extracted.push({ raw: change.path, hint: "file" });
          if (change.oldPath) extracted.push({ raw: change.oldPath, hint: "file" });
        }
      }
      if (typeof item.fileName === "string") {
        extracted.push({ raw: item.fileName, hint: "file" });
      }
      return extracted;
    case "file_search":
      for (const result of (item.results ?? []).slice(0, MAX_FILE_SEARCH_RESULTS)) {
        if (
          typeof result === "object" &&
          result !== null &&
          "fileName" in result &&
          typeof result.fileName === "string"
        ) {
          extracted.push({ raw: result.fileName, hint: "file" });
        }
      }
      return extracted;
    case "dynamic_tool":
      if (typeof item.viewedImagePath === "string") {
        extracted.push({ raw: item.viewedImagePath, hint: "file" });
      }
      extractDynamicToolInputPaths(item.input, extracted);
      return extracted;
    case "user_message":
      for (const record of (item.context?.records ?? []).toReversed()) {
        if (record.kind === "mention" && typeof record.path === "string") {
          extracted.push({ raw: record.path, hint: "auto" });
        } else if (record.kind === "review-comment" && typeof record.filePath === "string") {
          extracted.push({ raw: record.filePath, hint: "file" });
        }
      }
      return extracted;
    default:
      return extracted;
  }
}

function addCandidateDirectoriesForPath(
  extracted: ExtractedPath,
  workspaceRoot: string,
  homeDirectory: string | null | undefined,
  homeKey: string | null,
  scratchRootKey: string | null,
  seen: Set<string>,
  results: Array<string>,
): boolean {
  const sanitized = sanitizeLiteralPath(extracted.raw, workspaceRoot, homeDirectory);
  if (!sanitized) return false;

  const isFile =
    extracted.hint === "file" ||
    (extracted.hint === "auto" &&
      !sanitized.trailingSeparator &&
      looksLikeFilePath(sanitized.normalized));
  const initialDir = isFile ? parentDirectory(sanitized.normalized) : sanitized.normalized;
  if (!initialDir) return false;

  const pushIfValid = (dir: string): boolean => {
    const key = fallbackDirectoryKey(dir);
    if (!isSafeCandidateDirectory(key, homeKey, scratchRootKey)) return false;
    if (seen.has(key)) return results.length >= FILESYSTEM_METADATA_BATCH_LIMIT;
    seen.add(key);
    results.push(key);
    return results.length >= FILESYSTEM_METADATA_BATCH_LIMIT;
  };

  const scratchThreadRoot = scratchThreadRootFor(initialDir, scratchRootKey);
  if (pushIfValid(initialDir)) return true;

  // Inside a scratch directory, prioritize the per-thread scratch root right after the direct folder
  // so workspace-relative links resolve even from deeply nested tool paths.
  if (scratchThreadRoot !== null && scratchThreadRoot !== initialDir) {
    if (pushIfValid(scratchThreadRoot)) return true;
  }

  let current = parentDirectory(initialDir);
  for (let step = 0; step < MAX_ANCESTOR_STEPS && current !== null; step++) {
    const key = fallbackDirectoryKey(current);
    if (!isSafeCandidateDirectory(key, homeKey, scratchRootKey)) break;
    if (pushIfValid(key)) return true;
    if (scratchThreadRoot !== null && key === scratchThreadRoot) break;
    current = parentDirectory(key);
  }
  return results.length >= FILESYSTEM_METADATA_BATCH_LIMIT;
}

/**
 * Directories and bounded safe ancestors referenced by commands, file tools, and context records
 * above `reply`, latest first, excluding `exclude`.
 */
export function agentReferencedPathDirectories(
  items: ReadonlyArray<FallbackProjectedItem>,
  reply: TimelineItemRef,
  workspaceRoot: string,
  exclude: ReadonlyArray<string>,
  options: FallbackDirectoryOptions = {},
): ReadonlyArray<string> {
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  if (replyIndex <= 0) return [];

  const homeKey = inferNormalizedHome(workspaceRoot, options.homeDirectory);
  const scratchRootKey =
    options.scratchWorkspaceRoot && isAbsolutePath(options.scratchWorkspaceRoot)
      ? fallbackDirectoryKey(options.scratchWorkspaceRoot)
      : null;
  const seen = new Set(exclude.map(fallbackDirectoryKey));
  const results: Array<string> = [];

  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (!item) continue;
    for (const extracted of extractItemPaths(item)) {
      if (
        addCandidateDirectoriesForPath(
          extracted,
          workspaceRoot,
          options.homeDirectory,
          homeKey,
          scratchRootKey,
          seen,
          results,
        )
      ) {
        return results;
      }
    }
  }
  return results;
}

function extractTextReferencedThreadIds(text: string, environmentId: string): Array<string> {
  const ids: Array<string> = [];
  for (const match of text.matchAll(THREAD_LINK_PATTERN)) {
    const envId = match[1];
    const threadId = match[2];
    if (envId === environmentId && threadId) ids.push(threadId);
  }

  const parseContextBody = (body: string) => {
    const threadMatch = /(?:^|\n)\s*threadId:\s*([^\s\r\n]+)/.exec(body);
    if (!threadMatch?.[1]) return;
    const envMatch = /(?:^|\n)\s*environmentId:\s*([^\s\r\n]+)/.exec(body);
    if (envMatch?.[1] && envMatch[1] !== environmentId) return;
    ids.push(threadMatch[1]);
  };

  for (const block of text.matchAll(T3_CONTEXT_BLOCK_PATTERN)) {
    const content = block[1] ?? "";
    let matchedEntry = false;
    for (const entry of content.matchAll(CONTEXT_ENTRY_PATTERN)) {
      matchedEntry = true;
      parseContextBody(entry[1] ?? "");
    }
    if (!matchedEntry) parseContextBody(content);
  }

  return ids.reverse();
}

/**
 * Worktrees of same-environment threads referenced via composer context (`<t3_context>`, thread
 * links, reply citations) or fork/parent lineage above `reply`, latest first, excluding `exclude`.
 */
export function agentReferencedThreadWorktrees(
  items: ReadonlyArray<FallbackProjectedItem>,
  reply: TimelineItemRef,
  environmentId: string,
  exclude: ReadonlyArray<string>,
  environmentThreads: ReadonlyArray<FallbackThreadShell>,
  currentThreadShell?: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "forkedFrom"> | null,
): ReadonlyArray<string> {
  const replyIndex = items.findIndex(
    (row) => row.sourceThreadId === reply.sourceThreadId && row.sourceItemId === reply.sourceItemId,
  );
  if (replyIndex < 0) return [];

  const referencedThreadIds: Array<string> = [];
  const seenThreadIds = new Set<string>([reply.sourceThreadId]);
  if (currentThreadShell) seenThreadIds.add(currentThreadShell.id);

  const addThreadId = (threadId: string | null | undefined) => {
    if (!threadId || seenThreadIds.has(threadId)) return;
    seenThreadIds.add(threadId);
    referencedThreadIds.push(threadId);
  };

  for (let index = replyIndex - 1; index >= 0; index--) {
    const item = items[index]?.item;
    if (!item || item.type !== "user_message") continue;

    for (const record of (item.context?.records ?? []).toReversed()) {
      if (
        record.kind === "thread" &&
        typeof record.threadId === "string" &&
        record.environmentId === environmentId
      ) {
        addThreadId(record.threadId);
      } else if (record.kind === "response" && record.citation !== undefined) {
        if (record.citation.environmentId === environmentId) {
          addThreadId(record.citation.threadId);
        }
        for (const subagent of (record.subagents ?? []).toReversed()) {
          if ((subagent.environmentId ?? environmentId) === environmentId) {
            addThreadId(subagent.threadId);
          }
        }
      }
    }

    if (typeof item.text === "string" && item.text.length > 0) {
      for (const threadId of extractTextReferencedThreadIds(item.text, environmentId)) {
        addThreadId(threadId);
      }
    }
  }

  const threadById = new Map(environmentThreads.map((thread) => [thread.id as string, thread]));
  const lineageShells = [currentThreadShell, threadById.get(reply.sourceThreadId)];
  for (const shell of lineageShells) {
    if (!shell) continue;
    if (shell.forkedFrom?.type === "run") {
      addThreadId(shell.forkedFrom.threadId);
    }
    addThreadId(shell.lineage.parentThreadId);
    addThreadId(shell.lineage.rootThreadId);
  }

  const seenDirs = new Set(exclude.map(fallbackDirectoryKey));
  const results: Array<string> = [];
  for (const threadId of referencedThreadIds) {
    const worktreePath = threadById.get(threadId)?.worktreePath;
    if (!worktreePath) continue;
    const key = fallbackDirectoryKey(worktreePath);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    results.push(worktreePath);
    if (results.length >= FILESYSTEM_METADATA_BATCH_LIMIT) break;
  }
  return results;
}

/**
 * Builds prioritized lazy fallback groups:
 * G1: `cd` directories -> G2: tool/command literal paths & safe ancestors ->
 * G3: subagent delegate worktrees -> G4: `<t3_context>` & lineage thread worktrees.
 */
export function buildAgentFallbackDirectoryGroups(input: {
  readonly items: ReadonlyArray<FallbackProjectedItem>;
  readonly reply: TimelineItemRef;
  readonly workspaceRoot: string;
  readonly environmentId: string;
  readonly visited: ReadonlyArray<string>;
  readonly loadDelegates: (
    exclude: ReadonlyArray<string>,
    threads: ReadonlyArray<FallbackThreadShell>,
  ) => ReadonlyArray<string>;
  readonly loadEnvironmentThreads: () => Promise<ReadonlyArray<FallbackThreadShell>>;
  readonly currentThreadShell?: Pick<
    OrchestrationV2ThreadShell,
    "id" | "lineage" | "forkedFrom"
  > | null;
  readonly options?: FallbackDirectoryOptions;
}): ReadonlyArray<AgentDirectoryGroup> {
  const {
    items,
    reply,
    workspaceRoot,
    environmentId,
    visited,
    loadDelegates,
    loadEnvironmentThreads,
    currentThreadShell,
    options,
  } = input;

  let referencedPathsCache: ReadonlyArray<string> | null = null;
  let delegatesCache: ReadonlyArray<string> | null = null;
  let threadsPromise: Promise<ReadonlyArray<FallbackThreadShell>> | null = null;

  const getReferencedPaths = () => {
    referencedPathsCache ??= agentReferencedPathDirectories(
      items,
      reply,
      workspaceRoot,
      [workspaceRoot, ...visited],
      options,
    );
    return referencedPathsCache;
  };

  const getThreads = () => {
    threadsPromise ??= loadEnvironmentThreads();
    return threadsPromise;
  };

  const getDelegates = async () => {
    if (delegatesCache !== null) return delegatesCache;
    const threads = await getThreads();
    delegatesCache = loadDelegates([workspaceRoot, ...visited, ...getReferencedPaths()], threads);
    return delegatesCache;
  };

  const getReferencedThreads = async () => {
    const threads = await getThreads();
    const delegates = delegatesCache ?? [];
    return agentReferencedThreadWorktrees(
      items,
      reply,
      environmentId,
      [workspaceRoot, ...visited, ...getReferencedPaths(), ...delegates],
      threads,
      currentThreadShell,
    );
  };

  return [() => visited, getReferencedPaths, getDelegates, getReferencedThreads];
}
