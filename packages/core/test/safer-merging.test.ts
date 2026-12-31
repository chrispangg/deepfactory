import { afterEach, describe, expect, test } from "bun:test";
import { asPrompt, cleanUp, DATABASES, setUp, type Work } from "./child-run-host.ts";

afterEach(cleanUp);

interface Conflict {
  path: string;
  problem: string;
  otherVersion?: string;
}

interface MergeCase {
  /** The files both start from, besides `text.txt`, which holds eight numbered lines. */
  start?: Work;
  child: Work;
  parent: Work;
  /** What the parent hears about its first try. Without conflicts, the changes go in. */
  conflicts?: Conflict[];
  moved?: Array<{ from: string; to: string }>;
  /** The workspace in the end. With conflicts, that's after applying with `allowConflicts`. */
  files: Record<string, string | null>;
}

/** Runs a parent that changes its files while its child does, and then applies the child's changes. */
async function merge({ start, child, parent }: MergeCase, database: (typeof DATABASES)[number]) {
  const host = await setUp({ database });
  const { said } = await host.run(`
    const list = () => Object.fromEntries(
      fs.readdirSync(".", { recursive: true })
        .filter((path) => !path.startsWith(".git") && path !== "README.md")
        .map((path) => [path, fs.lstatSync(path)])
        .filter(([, stat]) => !stat.isDirectory())
        .map(([path, stat]) => [
          path,
          stat.isSymbolicLink()
            ? "-> " + fs.readlinkSync(path)
            : (stat.mode & 0o100 ? "*" : "") + fs.readFileSync(path, "utf8"),
        ]),
    );
    fs.writeFileSync("text.txt", "1\\n2\\n3\\n4\\n5\\n6\\n7\\n8\\n");
    await (${start ?? (() => {})})();
    const child = await spawn(${child}, { wait: true });
    await (${parent})();
    const before = { files: list(), status: git("status", "--porcelain") };
    const first = await call("apply_child_changes", { runId: child.id });
    const after = { files: list(), status: git("status", "--porcelain") };
    const forced = first.applied
      ? undefined
      : await call("apply_child_changes", { runId: child.id, allowConflicts: true });
    say({ child: child.id, before, first, after, forced, files: list(), refs: git("for-each-ref", "refs/this-run", "refs/" + child.id) });
  `);
  // A child's ID is in the names of files that are kept next to another.
  return JSON.parse(JSON.stringify(said[0]).replaceAll(said[0].child, "CHILD"));
}

const CASES: Record<string, MergeCase> = {
  "edits to different lines": {
    child: () => fs.writeFileSync("text.txt", "child\n2\n3\n4\n5\n6\n7\n8\n"),
    parent: () => fs.writeFileSync("text.txt", "1\n2\n3\n4\n5\n6\n7\nparent\n"),
    files: { "text.txt": "child\n2\n3\n4\n5\n6\n7\nparent\n" },
  },
  "the same change on both sides": {
    child: () => fs.writeFileSync("text.txt", "same\n"),
    parent: () => fs.writeFileSync("text.txt", "same\n"),
    files: { "text.txt": "same\n" },
  },

  "a file the child deleted and the parent edited": {
    child: () => {
      fs.rmSync("text.txt");
      fs.writeFileSync("child.txt", "child\n");
    },
    parent: () => fs.appendFileSync("text.txt", "parent\n"),
    conflicts: [{ path: "text.txt", problem: "Deleted by the child, and changed or renamed by you." }],
    files: { "text.txt": "1\n2\n3\n4\n5\n6\n7\n8\nparent\n", "child.txt": "child\n" },
  },
  "a file the parent deleted and the child edited": {
    child: () => {
      fs.appendFileSync("text.txt", "child\n");
      fs.writeFileSync("child.txt", "child\n");
    },
    parent: () => fs.rmSync("text.txt"),
    conflicts: [{ path: "text.txt", problem: "Deleted by you, and changed or renamed by the child." }],
    files: { "text.txt": "1\n2\n3\n4\n5\n6\n7\n8\nchild\n", "child.txt": "child\n" },
  },
  "a file both deleted": {
    child: () => fs.rmSync("text.txt"),
    parent: () => fs.rmSync("text.txt"),
    files: { "text.txt": null },
  },

  "a file the child renamed and the parent edited": {
    child: () => fs.renameSync("text.txt", "new.txt"),
    parent: () => fs.appendFileSync("text.txt", "parent\n"),
    moved: [{ from: "text.txt", to: "new.txt" }],
    files: { "text.txt": null, "new.txt": "1\n2\n3\n4\n5\n6\n7\n8\nparent\n" },
  },
  "a file the parent renamed and the child edited": {
    child: () => fs.appendFileSync("text.txt", "child\n"),
    parent: () => fs.renameSync("text.txt", "new.txt"),
    moved: [{ from: "text.txt", to: "new.txt" }],
    files: { "text.txt": null, "new.txt": "1\n2\n3\n4\n5\n6\n7\n8\nchild\n" },
  },
  "a file both renamed": {
    child: () => fs.renameSync("text.txt", "child.txt"),
    parent: () => fs.renameSync("text.txt", "parent.txt"),
    conflicts: [
      { path: "child.txt", problem: expect.stringContaining("text.txt renamed to parent.txt") },
      { path: "parent.txt", problem: expect.stringContaining("text.txt renamed to parent.txt") },
    ],
    files: {
      "text.txt": null,
      "child.txt": "1\n2\n3\n4\n5\n6\n7\n8\n",
      "parent.txt": "1\n2\n3\n4\n5\n6\n7\n8\n",
    },
  },
  "a file the child renamed and the parent deleted": {
    child: () => fs.renameSync("text.txt", "child.txt"),
    parent: () => fs.rmSync("text.txt"),
    conflicts: [{ path: "child.txt", problem: "Deleted by you, and changed or renamed by the child." }],
    files: { "text.txt": null, "child.txt": "1\n2\n3\n4\n5\n6\n7\n8\n" },
  },
  "a new file in a folder the parent renamed": {
    start: () => {
      fs.mkdirSync("old");
      fs.writeFileSync("old/a.txt", "a\nb\nc\nd\n");
    },
    child: () => fs.writeFileSync("old/child.txt", "child\n"),
    parent: () => fs.renameSync("old", "new"),
    files: { "new/a.txt": "a\nb\nc\nd\n", "old/child.txt": "child\n" },
  },

  "a binary file both changed": {
    start: () => fs.writeFileSync("logo.png", "\0start"),
    child: () => {
      fs.writeFileSync("logo.png", "\0child");
      fs.writeFileSync("child.txt", "child\n");
    },
    parent: () => fs.writeFileSync("logo.png", "\0parent"),
    conflicts: [
      {
        path: "logo.png",
        problem: "Both changed this file, and it can't be merged line by line.",
        otherVersion: "logo.png~CHILD",
      },
    ],
    files: { "logo.png": "\0parent", "logo.png~CHILD": "\0child", "child.txt": "child\n" },
  },
  "a binary file both changed, which the child also made executable": {
    start: () => fs.writeFileSync("tool", "\0start"),
    child: () => {
      fs.writeFileSync("tool", "\0child");
      fs.chmodSync("tool", 0o755);
    },
    parent: () => fs.writeFileSync("tool", "\0parent"),
    conflicts: [
      {
        path: "tool",
        problem: "Both changed this file, and it can't be merged line by line.",
        otherVersion: "tool~CHILD",
      },
    ],
    files: { tool: "*\0parent", "tool~CHILD": "*\0child" },
  },
  "a binary file both added": {
    child: () => fs.writeFileSync("logo.png", "\0child"),
    parent: () => {
      fs.writeFileSync("logo.png", "\0parent");
      git("add", "logo.png");
    },
    conflicts: [
      {
        path: "logo.png",
        problem: "Both added this file, and it can't be merged line by line.",
        otherVersion: "logo.png~CHILD",
      },
    ],
    files: { "logo.png": "\0parent", "logo.png~CHILD": "\0child" },
  },
  "two files that got the same name, one of which the other side made binary": {
    start: () => fs.writeFileSync("logo.png", "\0start"),
    child: () => {
      fs.rmSync("text.txt");
      fs.writeFileSync("new", "1\n2\n3\n4\n5\n6\n7\nchild\n");
    },
    parent: () => {
      fs.writeFileSync("text.txt", "\0parent");
      fs.renameSync("logo.png", "new");
    },
    conflicts: [
      {
        path: "new",
        problem: "Both added this file, and it can't be merged line by line.",
        otherVersion: "new~CHILD",
      },
      {
        path: "new",
        problem: "Another file got this name too. The version from the child is next to it.",
        otherVersion: "new~CHILD_1",
      },
    ],
    moved: [{ from: "text.txt", to: "new" }],
    files: {
      "text.txt": null,
      new: "\0start",
      "new~CHILD": "\0parent",
      "new~CHILD_1": "1\n2\n3\n4\n5\n6\n7\nchild\n",
    },
  },
  "a binary file only the child changed": {
    start: () => fs.writeFileSync("logo.png", "\0start"),
    child: () => fs.writeFileSync("logo.png", "\0child"),
    parent: () => fs.writeFileSync("parent.txt", "parent\n"),
    files: { "logo.png": "\0child", "parent.txt": "parent\n" },
  },
  "a binary file the child deleted and the parent changed": {
    start: () => fs.writeFileSync("logo.png", "\0start"),
    child: () => fs.rmSync("logo.png"),
    parent: () => fs.writeFileSync("logo.png", "\0parent"),
    conflicts: [{ path: "logo.png", problem: "Deleted by the child, and changed or renamed by you." }],
    files: { "logo.png": "\0parent" },
  },

  "a file one made executable and the other edited": {
    start: () => fs.writeFileSync("run.sh", "one\ntwo\n"),
    child: () => {
      fs.chmodSync("text.txt", 0o755);
      fs.appendFileSync("run.sh", "child\n");
    },
    parent: () => {
      fs.appendFileSync("text.txt", "parent\n");
      fs.chmodSync("run.sh", 0o755);
    },
    files: { "text.txt": "*1\n2\n3\n4\n5\n6\n7\n8\nparent\n", "run.sh": "*one\ntwo\nchild\n" },
  },
  "a file both added, which only the child made executable": {
    child: () => fs.writeFileSync("run.sh", "run\n", { mode: 0o755 }),
    parent: () => fs.writeFileSync("run.sh", "run\n"),
    conflicts: [{ path: "run.sh", problem: "Both added it, but only one side made it executable." }],
    files: { "run.sh": "run\n" },
  },

  "a link only the child changed": {
    start: () => fs.symlinkSync("text.txt", "link"),
    child: () => {
      fs.rmSync("link");
      fs.symlinkSync("README.md", "link");
      fs.symlinkSync("/nowhere", "broken");
    },
    parent: () => fs.appendFileSync("text.txt", "parent\n"),
    files: {
      link: "-> README.md",
      broken: "-> /nowhere",
      "text.txt": "1\n2\n3\n4\n5\n6\n7\n8\nparent\n",
    },
  },
  "a link both changed": {
    start: () => fs.symlinkSync("text.txt", "link"),
    child: () => {
      fs.rmSync("link");
      fs.symlinkSync("child", "link");
    },
    parent: () => {
      fs.rmSync("link");
      fs.symlinkSync("parent", "link");
    },
    conflicts: [{ path: "link", problem: "Both changed this link.", otherVersion: "link~CHILD" }],
    files: { link: "-> parent", "link~CHILD": "-> child" },
  },
  "a file the child turned into a link": {
    child: () => {
      fs.rmSync("text.txt");
      fs.symlinkSync("README.md", "text.txt");
    },
    parent: () => fs.writeFileSync("parent.txt", "parent\n"),
    files: { "text.txt": "-> README.md", "parent.txt": "parent\n" },
  },
  "a file the child turned into a link and the parent edited": {
    child: () => {
      fs.rmSync("text.txt");
      fs.symlinkSync("README.md", "text.txt");
    },
    parent: () => fs.appendFileSync("text.txt", "parent\n"),
    conflicts: [
      { path: "text.txt", problem: expect.stringContaining("had different types on each side") },
      { path: "text.txt~this-run", problem: expect.stringContaining("had different types on each side") },
    ],
    files: { "text.txt": "-> README.md", "text.txt~this-run": "1\n2\n3\n4\n5\n6\n7\n8\nparent\n" },
  },

  "a new file with the name the parent gave a file that the child turned into a link": {
    child: () => {
      fs.rmSync("text.txt");
      fs.symlinkSync("README.md", "text.txt");
      fs.writeFileSync("new.txt", "child\n");
    },
    parent: () => fs.renameSync("text.txt", "new.txt"),
    conflicts: [
      {
        path: "new.txt",
        problem: "Another file got this name too. The version from you is next to it.",
        otherVersion: "new.txt~this-run",
      },
    ],
    files: {
      "text.txt": "-> README.md",
      "new.txt": "child\n",
      "new.txt~this-run": "1\n2\n3\n4\n5\n6\n7\n8\n",
    },
  },

  "a file the child turned into a folder": {
    child: () => {
      fs.rmSync("text.txt");
      fs.mkdirSync("text.txt");
      fs.writeFileSync("text.txt/child.txt", "child\n");
    },
    parent: () => fs.writeFileSync("parent.txt", "parent\n"),
    files: { "text.txt/child.txt": "child\n", "parent.txt": "parent\n" },
  },
  "a file the child turned into a folder and the parent edited": {
    child: () => {
      fs.rmSync("text.txt");
      fs.mkdirSync("text.txt");
      fs.writeFileSync("text.txt/child.txt", "child\n");
    },
    parent: () => fs.appendFileSync("text.txt", "parent\n"),
    conflicts: [{ path: "text.txt~this-run", problem: expect.stringContaining("in the way of text.txt") }],
    files: {
      "text.txt/child.txt": "child\n",
      "text.txt~this-run": "1\n2\n3\n4\n5\n6\n7\n8\nparent\n",
    },
  },
};

for (const database of DATABASES) {
  describe(`merging a child's changes (${database})`, () => {
    for (const [name, mergeCase] of Object.entries(CASES)) {
      test(name, async () => {
        const { conflicts = [], moved, files } = mergeCase;
        const result = await merge(mergeCase, database);

        if (conflicts.length > 0) {
          expect(result.first).toMatchObject({ applied: false, reason: expect.stringContaining("Nothing") });
          expect(result.after).toEqual(result.before);
          expect(result.forced.applied).toBe(true);
          expect(result.forced.conflicts).toEqual(result.first.conflicts);
        } else {
          expect(result.first.applied).toBe(true);
        }
        expect(result.first.files).toEqual([...new Set(result.first.files)]);
        const byPath = (a: Conflict, b: Conflict) => (a.path < b.path ? -1 : 1);
        expect(result.first.conflicts.sort(byPath)).toEqual(conflicts);
        expect(result.first.moved).toEqual(moved);

        const wanted = Object.entries(files);
        const untouched = "text.txt" in files ? {} : { "text.txt": "1\n2\n3\n4\n5\n6\n7\n8\n" };
        expect(result.files).toEqual({
          ...("text.txt~this-run" in files || "text.txt/child.txt" in files ? {} : untouched),
          ...Object.fromEntries(wanted.filter(([, contents]) => contents !== null)),
        });
        expect(result.refs).toBe("");
      }, 60_000);
    }

    test("the chat warns about conflicts the parent left behind, until they're resolved", async () => {
      const host = await setUp({ database });
      const warnings = async (runId: string) =>
        (await host.stateStore.listEvents({ runId })).flatMap(({ event }) =>
          event.kind === "error" && event.code === "CONFLICTS_NOT_RESOLVED" ? [event] : [],
        );
      const { run, said } = await host.run(async () => {
        fs.writeFileSync("logo.png", "\0start");
        const child = await spawn(
          () => {
            fs.writeFileSync("logo.png", "\0child");
            fs.writeFileSync("README.md", "child\n");
          },
          { wait: true },
        );
        fs.writeFileSync("logo.png", "\0parent");
        fs.writeFileSync("README.md", "parent\n");
        await call("apply_child_changes", { runId: child.id, allowConflicts: true });
        say(child.id);
      });
      const [warning, ...others] = await warnings(run.id);
      expect(others).toEqual([]);
      expect(warning).toMatchObject({ fatal: false });
      expect(warning!.message).toContain(`Second versions of files: logo.png~${said[0]}.`);
      expect(warning!.message).toContain("Files with conflict markers: README.md.");

      await host.engine.submitFollowUp(run.id, {
        content: asPrompt(() => {
          for (const file of fs.readdirSync(".")) if (file.includes("~")) fs.rmSync(file);
          fs.writeFileSync("README.md", "both\n");
        }),
      });
      expect((await host.settle(run.id)).run.status).toBe("succeeded");
      expect(await warnings(run.id)).toHaveLength(1);
    }, 60_000);

    test("an ignored file of the parent's is never overwritten", async () => {
      const { said } = await (await setUp({ database })).run(async () => {
        const child = await spawn(
          () => {
            fs.writeFileSync(".gitignore", "");
            fs.writeFileSync(".env", "child\n");
            fs.writeFileSync("child.txt", "child\n");
          },
          { wait: true },
        );
        fs.writeFileSync(".env", "parent\n");
        const applied = await call("apply_child_changes", { runId: child.id, allowConflicts: true });
        say({ applied, env: read(".env"), child: read("child.txt"), ignore: read(".gitignore") });
      });
      expect(said[0]).toMatchObject({
        applied: { applied: false, reason: expect.stringContaining(".env") },
        env: "parent\n",
        child: null,
        ignore: ".env\n",
      });
    }, 60_000);

    test("applying again adds only what's new, and what the parent staged stays staged", async () => {
      const { said } = await (await setUp({ database })).run(async () => {
        const child = await spawn(() => fs.writeFileSync("child.txt", "child\n"), { wait: true });
        fs.writeFileSync("staged.txt", "staged\n");
        git("add", "staged.txt");
        fs.writeFileSync("staged.txt", "edited later\n");
        const first = await call("apply_child_changes", { runId: child.id });
        const status = git("status", "--porcelain");
        const second = await call("apply_child_changes", { runId: child.id });
        say({ first, second, status, after: git("status", "--porcelain"), index: git("show", ":staged.txt"), staged: read("staged.txt") });
      });
      expect(said[0]).toMatchObject({
        first: { applied: true, conflicts: [] },
        second: { applied: true, conflicts: [] },
        status: "AM staged.txt\n?? child.txt\n",
        after: "AM staged.txt\n?? child.txt\n",
        index: "staged\n",
        staged: "edited later\n",
      });
    }, 60_000);

    test("a moved submodule is reported and not applied", async () => {
      const { said } = await (await setUp({ database })).run(async () => {
        const child = await spawn(
          () => {
            const commit = git("rev-parse", "HEAD").trim();
            fs.mkdirSync("lib");
            git("clone", "-q", ".", "lib");
            git("update-index", "--add", "--cacheinfo", "160000", commit, "lib");
            fs.writeFileSync("child.txt", "child\n");
          },
          { wait: true },
        );
        const applied = await call("apply_child_changes", { runId: child.id });
        say({ applied, child: read("child.txt"), lib: fs.existsSync("lib") });
      });
      expect(said[0]).toMatchObject({
        applied: { applied: true, files: ["child.txt"], leftOut: ["lib"] },
        child: "child\n",
        lib: false,
      });
    }, 60_000);

    test("large files are merged, kept side by side, or refused by name", async () => {
      const { said } = await (
        await setUp({ database, maxHandoffBytes: 1024 * 1024 })
      ).run(async () => {
        const fill = (byte: number, kib: number) => {
          const buf = Buffer.alloc(kib * 1024, 0x41 + byte);
          buf[0] = 0;
          return buf;
        };
        fs.writeFileSync("video.bin", fill(0, 512));
        fs.writeFileSync("log.txt", "a line of the log\n".repeat(50_000));
        const both = await spawn(
          () => {
            const buf = Buffer.alloc(768 * 1024, 0x42);
            buf[0] = 0;
            fs.writeFileSync("video.bin", buf);
            fs.appendFileSync("log.txt", "child\n");
          },
          { wait: true },
        );
        const tooLarge = await spawn(
          () => {
            const crypto = process.getBuiltinModule("node:crypto");
            fs.writeFileSync("video.bin", crypto.randomBytes(1536 * 1024));
          },
          { wait: true },
        );
        // Larger than a child's changes may be. It never leaves the parent's workspace.
        fs.writeFileSync("video.bin", fill(2, 2048));
        fs.writeFileSync("log.txt", `parent\n${fs.readFileSync("log.txt", "utf8")}`);
        const applied = await call("apply_child_changes", { runId: both.id, allowConflicts: true });
        const refused = await call("apply_child_changes", { runId: tooLarge.id, allowConflicts: true });
        const log = fs.readFileSync("log.txt", "utf8");
        say({
          child: both.id,
          applied,
          refused,
          mine: fs.readFileSync("video.bin").equals(fill(2, 2048)),
          theirs: fs.readFileSync(`video.bin~${both.id}`).equals(fill(1, 768)),
          log: [log.startsWith("parent\n"), log.endsWith("child\n"), log.length],
        });
      });
      const [report] = said;
      expect(report.applied).toMatchObject({
        applied: true,
        conflicts: [{ path: "video.bin", otherVersion: `video.bin~${report.child}` }],
      });
      expect(report.refused.error).toMatch(/1 MiB limit.*video\.bin/);
      expect(report).toMatchObject({ mine: true, theirs: true });
      expect(report.log).toEqual([true, true, 18 * 50_000 + 7 + 6]);
    }, 120_000);

    test("with an older git, only changes that fit exactly are applied", async () => {
      const { said } = await (await setUp({ database, oldGit: true })).run(async () => {
        const fits = await spawn(
          () => {
            fs.writeFileSync("child.txt", "child\n");
            fs.rmSync(".gitignore");
          },
          { wait: true },
        );
        const clashes = await spawn(
          () => {
            fs.writeFileSync("README.md", "child\n");
            fs.writeFileSync("other.txt", "other\n");
          },
          { wait: true },
        );
        fs.writeFileSync("README.md", "parent\n");
        const applied = await call("apply_child_changes", { runId: fits.id });
        const refused = await call("apply_child_changes", { runId: clashes.id, allowConflicts: true });
        say({
          applied,
          refused,
          files: ["child.txt", ".gitignore", "README.md", "other.txt"].map(read),
          refs: git("for-each-ref", "refs/this-run"),
        });
      });
      const refusedReason = said[0].refused.reason as string;
      expect(said[0]).toMatchObject({
        applied: { applied: true, conflicts: [] },
        refused: { applied: false, conflicts: [], reason: expect.stringContaining("git 2.38") },
        files: ["child\n", null, "parent\n", null],
        refs: "",
      });
      expect(refusedReason).toContain("README.md");
    }, 60_000);

    test("in a repository the parent started over, only changes that fit exactly are applied", async () => {
      const { said } = await (await setUp({ database })).run(async () => {
        const fits = await spawn(() => fs.writeFileSync("child.txt", "child\n"), { wait: true });
        const clashes = await spawn(() => fs.writeFileSync("README.md", "child\n"), { wait: true });
        fs.rmSync(".git", { recursive: true });
        git("init", "-q");
        fs.writeFileSync("README.md", "parent\n");
        const applied = await call("apply_child_changes", { runId: fits.id });
        const refused = await call("apply_child_changes", { runId: clashes.id, allowConflicts: true });
        say({ applied, refused, files: ["child.txt", "README.md"].map(read) });
      });
      expect(said[0]).toMatchObject({
        applied: { applied: true, conflicts: [] },
        refused: { applied: false, reason: expect.stringContaining("files the child started from are gone") },
        files: ["child\n", "parent\n"],
      });
    }, 60_000);
  });
}
