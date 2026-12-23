import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunDiffResponse, RunFilesResponse } from "@/types/api";
import {
  buildFileChanges,
  countChanges,
  type FileChange,
  getInitiallyOpenPaths,
  parseUnifiedDiff,
} from "./run-changes";

function numberedLines(count: number): string {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("");
}

describe("parseUnifiedDiff on real git output", () => {
  let repo: string;
  let changes: Map<string, FileChange>;

  function git(...args: string[]): string {
    const proc = Bun.spawnSync(
      ["git", "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
      { cwd: repo },
    );
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return proc.stdout.toString();
  }
  const write = (path: string, content: string | Uint8Array) =>
    writeFileSync(join(repo, path), content);

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "specfoundry-changes-"));
    git("init", "--quiet", "--initial-branch=main");
    mkdirSync(join(repo, "src"));
    write("src/edited.ts", `function top() {\n${numberedLines(30)}}\n`);
    write("src/old-name.ts", numberedLines(20));
    write("src/moved.ts", numberedLines(25));
    write("src/removed.ts", "-- a comment\nlast\n");
    write("src/my notes.md", "one\n");
    write("logo.png", new Uint8Array([0, 1, 2, 3]));
    write("run.sh", "echo hi\n");
    write("café.txt", "one\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");

    write(
      "src/edited.ts",
      `function top() {\n${numberedLines(30).replace("line 2\n", "changed 2\n").replace("line 28\n", "line 28\nextra\r\n")}}\n`,
    );
    renameSync(join(repo, "src/old-name.ts"), join(repo, "src/new-name.ts"));
    write("src/new-name.ts", numberedLines(20).replace("line 10\n", "line ten\n"));
    renameSync(join(repo, "src/moved.ts"), join(repo, "moved.ts"));
    rmSync(join(repo, "src/removed.ts"));
    write("src/my notes.md", "one\ntwo");
    write("logo.png", new Uint8Array([0, 9, 9, 9]));
    chmodSync(join(repo, "run.sh"), 0o755);
    write("café.txt", "two\n");
    write("src/added.ts", "--- not a header\n+++ nor this\n");
    write("empty.txt", "");
    git("add", "--all");

    changes = new Map(parseUnifiedDiff(git("diff", "HEAD")).map((f) => [f.path, f]));
  });

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  test("finds every changed file once", () => {
    expect([...changes.keys()].sort()).toEqual([
      "café.txt",
      "empty.txt",
      "logo.png",
      "moved.ts",
      "run.sh",
      "src/added.ts",
      "src/edited.ts",
      "src/my notes.md",
      "src/new-name.ts",
      "src/removed.ts",
    ]);
  });

  test("numbers lines by the new file across hunks", () => {
    const file = changes.get("src/edited.ts")!;
    expect(file).toMatchObject({ status: "modified", additions: 2, deletions: 1 });
    expect(file.rows.find((r) => r.kind === "delete")).toEqual({ kind: "delete", text: "line 2" });
    expect(file.rows.filter((r) => r.kind === "add")).toEqual([
      { kind: "add", line: 3, text: "changed 2" },
      { kind: "add", line: 30, text: "extra" },
    ]);
    expect(file.rows.filter((r) => r.kind === "hunk")).toHaveLength(1);
  });

  test("reads renames, with and without edits", () => {
    expect(changes.get("src/new-name.ts")).toMatchObject({
      status: "renamed",
      previousPath: "src/old-name.ts",
      additions: 1,
      deletions: 1,
    });
    expect(changes.get("moved.ts")).toMatchObject({
      status: "renamed",
      previousPath: "src/moved.ts",
      rows: [],
    });
  });

  test("doesn't mistake file contents for diff headers", () => {
    expect(changes.get("src/removed.ts")).toMatchObject({ status: "deleted", deletions: 2 });
    expect(changes.get("src/removed.ts")!.rows[0]!.text).toBe("-- a comment");
    expect(changes.get("src/added.ts")).toMatchObject({ status: "added", additions: 2 });
    expect(changes.get("src/added.ts")!.rows[1]!.text).toBe("+++ nor this");
  });

  test("reads changes that have no lines", () => {
    expect(changes.get("logo.png")).toMatchObject({ binary: true, rows: [] });
    expect(changes.get("empty.txt")).toMatchObject({ status: "added", rows: [] });
    expect(changes.get("run.sh")).toMatchObject({
      modeChange: { from: "100644", to: "100755" },
      rows: [],
    });
  });

  test("keeps the missing final newline marker out of the counts", () => {
    const file = changes.get("src/my notes.md")!;
    expect(file).toMatchObject({ additions: 1, deletions: 0 });
    expect(file.rows.at(-1)).toEqual({ kind: "note", text: "No newline at end of file" });
  });
});

describe("buildFileChanges", () => {
  const diff: RunDiffResponse = {
    runId: "run-1",
    snapshotKey: "snap-1",
    branchName: "work",
    stats: { filesChanged: 5, insertions: 1, deletions: 1 },
    unifiedDiff:
      "diff --git a/m.ts b/m.ts\n--- a/m.ts\n+++ b/m.ts\n@@ -1 +1 @@\n-old\n+new\n",
    untrackedFiles: ["a.ts", "big.log", "photo.png", "z.ts"],
  };
  const files: RunFilesResponse = {
    runId: "run-1",
    snapshotKey: "snap-1",
    files: [
      { path: "a.ts", kind: "untracked", sizeBytes: 8, preview: "one\ntwo\n" },
      { path: "big.log", kind: "untracked", sizeBytes: 50_000, preview: "é\nx", truncated: true },
      { path: "m.ts", kind: "modified", sizeBytes: 60, preview: "diff --git a/m.ts b/m.ts" },
      { path: "photo.png", kind: "untracked", sizeBytes: 900, isBinary: true },
      { path: "z.ts", kind: "untracked", sizeBytes: 0, preview: "" },
    ],
  };

  test("adds new-file contents to the tracked diff, in path order", () => {
    const changes = buildFileChanges(diff, files);
    expect(changes.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ["a.ts", "added", 2, 0],
      ["big.log", "added", 2, 0],
      ["m.ts", "modified", 1, 1],
      ["photo.png", "added", 0, 0],
      ["z.ts", "added", 0, 0],
    ]);
    expect(changes[0]!.rows[1]).toEqual({ kind: "add", line: 2, text: "two" });
    expect(changes[3]!.binary).toBe(true);
  });

  test("records how much of a cut file is shown", () => {
    const big = buildFileChanges(diff, files).find((f) => f.path === "big.log");
    expect(big).toMatchObject({ shownBytes: 4, sizeBytes: 50_000 });
  });

  test("still lists new files when their contents didn't load", () => {
    const changes = buildFileChanges(diff, null);
    expect(changes).toHaveLength(5);
    expect(changes[0]).toMatchObject({ path: "a.ts", contentsMissing: true, rows: [] });
  });

  test("returns nothing without a diff", () => {
    expect(buildFileChanges(null, null)).toEqual([]);
  });
});

test("countChanges leaves files that were cut short out of the line totals", () => {
  const file = { path: "a", status: "added", binary: false, additions: 3, deletions: 1, rows: [] };
  const files = [file, { ...file, shownBytes: 4, sizeBytes: 50_000 }] as FileChange[];
  expect(countChanges(files)).toEqual({ files: 2, additions: 3, deletions: 1, uncounted: 1 });
});

describe("getInitiallyOpenPaths", () => {
  const file = (path: string, rows: number, status: FileChange["status"] = "modified") => ({
    path,
    status,
    binary: false,
    additions: rows,
    deletions: 0,
    rows: Array.from({ length: rows }, () => ({ kind: "add" as const, text: "" })),
  });

  test("opens files from the top until there's enough to read", () => {
    const files = [file("a", 300), file("gone", 20, "deleted"), file("b", 90), file("c", 50)];
    expect([...getInitiallyOpenPaths(files)]).toEqual(["a", "b"]);
  });

  test("skips a long file so the ones after it are readable", () => {
    expect([...getInitiallyOpenPaths([file("lock", 5000), file("b", 1)])]).toEqual(["b"]);
  });

  test("opens the first file when they're all long", () => {
    expect([...getInitiallyOpenPaths([file("a", 5000), file("b", 900)])]).toEqual(["a"]);
  });
});
