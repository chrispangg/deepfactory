import type { RunDiffResponse, RunFilesResponse, RunSnapshotFileEntry } from "@/types/api";

export interface DiffRow {
  kind: "context" | "add" | "delete" | "hunk" | "note";
  /** Line number in the new version of the file. Deleted lines have none. */
  line?: number;
  text: string;
}

export interface FileChange {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  modeChange?: { from: string; to: string };
  additions: number;
  deletions: number;
  rows: DiffRow[];
  sizeBytes?: number;
  /** Set when the server cut the contents, so `rows` and `additions` cover only the start. */
  shownBytes?: number;
  contentsMissing?: boolean;
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Git C-quotes paths with special characters and writes non-ASCII bytes in octal. */
function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (const [token, octal, escaped] of raw
    .slice(1, -1)
    .matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else if (escaped) bytes.push(C_ESCAPES[escaped] ?? escaped.charCodeAt(0));
    else bytes.push(...encoder.encode(token));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripSidePrefix(path: string): string {
  return path.replace(/^[ab]\//, "");
}

/** Reads a path from a `---` or `+++` line. Git ends the line with a tab when the path has spaces. */
function parseSidePath(raw: string): string | null {
  const path = unquoteGitPath(raw.replace(/\t$/, ""));
  return path === "/dev/null" ? null : stripSidePrefix(path);
}

/** Binary, empty and mode-only changes name the file only here. Both sides then have the same path. */
function parseHeaderPath(rest: string): string {
  const quoted = rest.match(/^"(?:[^"\\]|\\.)*"/);
  const left = quoted ? quoted[0] : rest.slice(0, (rest.length - 1) / 2);
  return stripSidePrefix(unquoteGitPath(left));
}

export function parseUnifiedDiff(unifiedDiff: string): FileChange[] {
  const files: FileChange[] = [];
  let file: FileChange | null = null;
  let oldMode = "";
  let inHunk = false;
  let nextLine = 0;

  for (const line of unifiedDiff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff ")) {
      inHunk = false;
      file = null;
      if (line.startsWith("diff --git ")) {
        file = {
          path: parseHeaderPath(line.slice("diff --git ".length)),
          status: "modified",
          binary: false,
          additions: 0,
          deletions: 0,
          rows: [],
        };
        files.push(file);
      }
      continue;
    }
    if (!file) continue;

    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
    if (hunk) {
      nextLine = Number(hunk[1]);
      if (hunk[2] || file.rows.length > 0) file.rows.push({ kind: "hunk", text: hunk[2] ?? "" });
      inHunk = true;
      continue;
    }

    if (inHunk) {
      const text = line.slice(1).replace(/\r$/, "");
      if (line.startsWith("+")) {
        file.additions++;
        file.rows.push({ kind: "add", line: nextLine++, text });
      } else if (line.startsWith("-")) {
        file.deletions++;
        file.rows.push({ kind: "delete", text });
      } else if (line.startsWith("\\")) {
        file.rows.push({ kind: "note", text: text.trim() });
      } else {
        file.rows.push({ kind: "context", line: nextLine++, text });
      }
      continue;
    }

    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("old mode ")) oldMode = line.slice("old mode ".length);
    else if (line.startsWith("new mode ")) {
      file.modeChange = { from: oldMode, to: line.slice("new mode ".length) };
    } else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.previousPath = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      file.path = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      file.path = parseSidePath(line.slice(4)) ?? file.path;
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      file.binary = true;
    }
  }

  return files;
}

function toNewFile(path: string, entry: RunSnapshotFileEntry | undefined): FileChange {
  const base: FileChange = {
    path,
    status: "added",
    binary: Boolean(entry?.isBinary),
    additions: 0,
    deletions: 0,
    rows: [],
    ...(entry ? { sizeBytes: entry.sizeBytes } : {}),
  };
  if (base.binary) return base;
  if (entry?.preview === undefined) return { ...base, contentsMissing: true };
  if (entry.preview === "") return base;

  const rows = entry.preview
    .replace(/\n$/, "")
    .split("\n")
    .map((text, i): DiffRow => ({ kind: "add", line: i + 1, text: text.replace(/\r$/, "") }));
  return {
    ...base,
    rows,
    additions: rows.length,
    ...(entry.truncated
      ? { shownBytes: new TextEncoder().encode(entry.preview).byteLength }
      : {}),
  };
}

/**
 * Joins the two places a run's changes live: the git diff for tracked files, and the workspace
 * snapshot for new files that git isn't tracking yet.
 */
export function buildFileChanges(
  diff: RunDiffResponse | null,
  files: RunFilesResponse | null,
): FileChange[] {
  if (!diff) return [];
  const entries = new Map(
    (files?.files ?? []).filter((f) => f.kind === "untracked").map((f) => [f.path, f]),
  );
  const newPaths = new Set([...diff.untrackedFiles, ...entries.keys()]);

  return [
    ...parseUnifiedDiff(diff.unifiedDiff).filter((f) => !newPaths.has(f.path)),
    ...[...newPaths].map((path) => toNewFile(path, entries.get(path))),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const OPEN_ROW_BUDGET = 400;

/** Opens the files that fit in a comfortable read, skipping long ones. Deleted files stay closed. */
export interface ChangeTotals {
  files: number;
  additions: number;
  deletions: number;
  /** Files too large to load in full, so their lines aren't in the totals. */
  uncounted: number;
}

export function countChanges(files: FileChange[]): ChangeTotals {
  const counted = files.filter((f) => f.shownBytes === undefined);
  return {
    files: files.length,
    additions: counted.reduce((sum, f) => sum + f.additions, 0),
    deletions: counted.reduce((sum, f) => sum + f.deletions, 0),
    uncounted: files.length - counted.length,
  };
}

export function getInitiallyOpenPaths(files: FileChange[]): Set<string> {
  const open = new Set<string>();
  const readable = files.filter((f) => f.rows.length > 0 && f.status !== "deleted");
  let used = 0;
  for (const file of readable) {
    if (used + file.rows.length > OPEN_ROW_BUDGET) continue;
    open.add(file.path);
    used += file.rows.length;
  }
  if (open.size === 0 && readable[0]) open.add(readable[0].path);
  return open;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
