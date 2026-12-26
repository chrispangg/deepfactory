import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createDir(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-checks-"));
  dirs.push(dir);
  const write = (path: string, text = "x\n") => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const [path, text] of Object.entries(files)) write(path, text);
  return { dir, write };
}

function run(script: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["node", join(REPO, "apps/web/scripts", script), ...args], {
    cwd,
    env: { ...process.env, ...env },
  });
  return { passed: proc.exitCode === 0, output: `${proc.stdout}${proc.stderr}` };
}

describe("imports:check", () => {
  const check = (file: string, text: string) => {
    const { dir } = createDir({ [file]: text });
    return run("check-imports.mjs", [dir], dir);
  };

  test.each([
    ["shared code using a feature", "lib/a.ts", 'import { b } from "@/features/chat/b";'],
    ["shared code using the app", "components/a.tsx", 'export * from "@/app/provider";'],
    ["a feature using the app", "features/chat/a.ts", 'import type { A } from "@/app/provider";'],
    ["a feature using another", "features/chat/a.ts", 'import {\n  b,\n} from "@/features/home/b";'],
    ["a relative path to another feature", "features/chat/hooks/a.ts", 'import { b } from "../../home/b";'],
    ["an import that loads later", "features/chat/a.ts", 'const b = await import("@/features/home/b");'],
    ["an import without names", "lib/a.ts", 'import "../features/chat/b";'],
    ["a barrel file", "features/chat/index.ts", ""],
  ])("refuses %s", (_name, file, text) => {
    const { passed, output } = check(file, text);
    expect(output).toContain(`${file}: `);
    expect(passed).toBe(false);
  });

  test.each([
    ["the app using a feature", "app/page.tsx", 'import { b } from "@/features/chat/b";'],
    ["a feature using shared code and itself", "features/chat/ui/a.ts", 'import "@/lib/b"; import "../utils/c";'],
    ["packages", "lib/a.ts", 'import { useState } from "react";'],
  ])("allows %s", (_name, file, text) => {
    expect(check(file, text)).toMatchObject({ passed: true });
  });
});

describe("docs:changed", () => {
  const PAGE = "apps/web/content/docs/developers/index.mdx";

  /** A repository with one commit on `main`, on a new branch. */
  function createRepo() {
    const { dir, write } = createDir();
    cpSync(join(REPO, "AGENTS.md"), join(dir, "AGENTS.md"));
    const git = (...args: string[]) => {
      const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    };
    const commit = (message: string, ...paths: string[]) => {
      for (const path of paths) write(path, `${message}\n`);
      git("add", "-A");
      git("commit", "--quiet", "--allow-empty", "-m", message);
    };
    git("init", "--quiet", "--initial-branch=main");
    commit("Start", "apps/cli/src/cli.ts", PAGE);
    git("switch", "--quiet", "-c", "branch");
    return { dir, write, git, commit, check: (base = "main") => run("check-docs-changed.mjs", [base], dir) };
  }

  test("flags code without docs, and names the pages", () => {
    const { commit, check } = createRepo();
    commit("Add a flag", "apps/cli/src/cli.ts", "packages/core/src/new-file.ts");
    const { passed, output } = check();
    expect(passed).toBe(false);
    expect(output).toContain("apps/cli/src/cli.ts\n    described in `(user-guide)/reference/cli.mdx`");
    expect(output).toContain("packages/core/src/new-file.ts");
    expect(output).toContain("No docs needed: <reason>");
  });

  test("flags work that isn't committed yet", () => {
    const { write, check } = createRepo();
    write("Dockerfile");
    expect(check()).toMatchObject({ passed: false });
  });

  test("passes once a page changes too", () => {
    const { commit, check } = createRepo();
    commit("Add a flag", "apps/cli/src/cli.ts");
    commit("Describe it", PAGE);
    expect(check()).toMatchObject({ passed: true });
  });

  test("passes when a commit says why no docs are needed", () => {
    const { commit, check } = createRepo();
    commit("Tidy up\n\nNo docs needed: only renames a variable", "apps/cli/src/cli.ts");
    const { passed, output } = check();
    expect(output).toContain("no docs needed: only renames a variable");
    expect(passed).toBe(true);
  });

  test("a reason is required, and one already on main doesn't count", () => {
    const { git, commit, check } = createRepo();
    git("switch", "--quiet", "main");
    commit("No docs needed: old work");
    git("switch", "--quiet", "-c", "next");
    commit("No docs needed:", "apps/cli/src/cli.ts");
    expect(check()).toMatchObject({ passed: false });
  });

  test("ignores tests and other files", () => {
    const { commit, check } = createRepo();
    commit("Test more", "packages/spec/test/a.test.ts", "apps/web/src/lib/a.test.ts", "apps/web/e2e/a.e2e.ts", "docs/DESIGN.md");
    expect(check()).toMatchObject({ passed: true });
  });

  test("on CI's merge commit, compares with the base and reads the branch's messages", () => {
    const { git, commit, check } = createRepo();
    commit("Add a flag", "apps/cli/src/cli.ts");
    git("switch", "--quiet", "main");
    commit("Other work", PAGE);
    git("switch", "--quiet", "--detach");
    git("merge", "--quiet", "--no-edit", "branch");
    expect(check("HEAD^1")).toMatchObject({ passed: false });

    git("switch", "--quiet", "branch");
    commit("No docs needed: not finished");
    git("switch", "--quiet", "--detach", "main");
    git("merge", "--quiet", "--no-edit", "branch");
    expect(check("HEAD^1")).toMatchObject({ passed: true });
  });

  test("uses GITHUB_BASE_REF when no base argument is passed", () => {
    const { git, commit, dir } = createRepo();
    git("update-ref", "refs/remotes/origin/release", "main");
    commit("Add a flag", "apps/cli/src/cli.ts");
    const result = run("check-docs-changed.mjs", [], dir, { GITHUB_BASE_REF: "release" });
    expect(result.passed).toBe(false);
    expect(result.output).toContain("apps/cli/src/cli.ts");
  });

  test("the table in AGENTS.md names real files", () => {
    const rows = readFileSync(join(REPO, "AGENTS.md"), "utf8").split("\n").filter((line) => line.startsWith("| `"));
    expect(rows.length).toBeGreaterThan(10);
    const missing = rows.flatMap((row) => {
      const [, code = "", pages = ""] = row.split("|");
      const paths = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
      return [
        ...paths(code.replace(/\(.*?\)/g, "")).filter((path) => [...new Bun.Glob(path.replace(/\/$/, "")).scanSync({ cwd: REPO, onlyFiles: false, dot: true })].length === 0),
        ...paths(pages).filter((page) => !existsSync(join(REPO, "apps/web/content/docs", page))),
      ];
    });
    expect(missing).toEqual([]);
  });
});
