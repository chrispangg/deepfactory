import { splitPatch } from "./git-patch.ts";
import { type createWorkspaceShell, SNAPSHOT_IDENTITY } from "./workspace-snapshot.ts";

type Shell = ReturnType<typeof createWorkspaceShell>;

/** Names the parent's side of a merge. The child's side is named by its run ID. */
export const PARENT_LABEL = "this-run";
const SECOND_VERSION = /~(this-run|run-[0-9a-f]{8})(_\d+)?$/;
const ADDED_MARKER = /^\+(<<<<<<< this-run|>>>>>>> run-[0-9a-f]{8})(?=[:\r\n])/m;

/** One of the two sides of a merge. */
export interface MergeSide {
  tree: string;
  /** Names it in conflict markers, and in the names of files that are kept next to another. */
  label: string;
  /** Names it in a sentence, such as "the child run". */
  who: string;
}

export interface MergeConflict {
  path: string;
  problem: string;
  /** Where the second version is, if the two can't share one file. */
  otherVersion?: string;
}

/** Changes to a file that ended up in another one, because the other side had renamed it. */
export interface MovedChanges {
  from: string;
  to: string;
}

export interface TreeMerge {
  /** Holds both sides of every conflict. */
  tree: string;
  conflicts: MergeConflict[];
  moved: MovedChanges[];
}

interface Entry {
  mode: string;
  oid: string;
}

/** The versions of a conflicting path. One is missing if that side doesn't have the file. */
interface Stages {
  base?: Entry;
  ours?: Entry;
  theirs?: Entry;
}

interface GitMerge {
  tree: string;
  stages: Map<string, Stages>;
  /** The first thing git says about each conflicting path. */
  messages: Map<string, string>;
}

const SYMLINK = "120000";

function parseMerge(output: string): GitMerge {
  const parts = output.split("\0");
  const tree = parts.shift()!.trim();
  const stages = new Map<string, Stages>();
  const messages = new Map<string, string>();

  for (let line = parts.shift(); line; line = parts.shift()) {
    const [, mode, oid, stage, path] = /^(\d+) (\w+) ([123])\t(.*)$/s.exec(line)!;
    const side = stage === "1" ? "base" : stage === "2" ? "ours" : "theirs";
    stages.set(path!, { ...stages.get(path!), [side]: { mode: mode!, oid: oid! } });
  }
  while (parts.length > 3) {
    const paths = parts.splice(0, 1 + Number(parts[0])).slice(1);
    const [type, message] = parts.splice(0, 2);
    if (!type!.startsWith("CONFLICT")) continue;
    for (const path of paths) {
      if (!messages.has(path)) messages.set(path, message!.trim().replace(/^CONFLICT \([^)]*\): /, ""));
    }
  }
  return { tree, stages, messages };
}

/** Returns undefined if this git can't do it, which takes version 2.38. */
async function mergeWithGit(
  shell: Shell,
  base: string,
  sides: [MergeSide, MergeSide],
): Promise<GitMerge | undefined> {
  const refs: string[] = [];
  try {
    for (const { tree, label } of sides) {
      const commit = await shell.run(["git", ...SNAPSHOT_IDENTITY, "commit-tree", tree, "-p", base, "-m", label]);
      await shell.run(["git", "update-ref", `refs/${label}`, commit]);
      refs.push(`refs/${label}`);
    }
    const res = await shell.attempt([
      "git",
      // Off, because it moves a new file when others left its folder, which nobody asked for.
      "-c",
      "merge.directoryRenames=false",
      "merge-tree",
      "--write-tree",
      "-z",
      ...sides.map((side) => side.label),
    ]);
    return res.exitCode <= 1 ? parseMerge(res.stdout) : undefined;
  } finally {
    for (const ref of refs) await shell.attempt(["git", "update-ref", "-d", ref]);
  }
}

async function listFiles(shell: Shell, tree: string): Promise<Map<string, Entry>> {
  const { stdout } = await shell.attempt(["git", "ls-tree", "-r", "-z", tree]);
  return new Map(
    stdout
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [, mode, oid, path] = /^(\d+) \w+ (\w+)\t(.*)$/s.exec(line)!;
        return [path!, { mode: mode!, oid: oid! }];
      }),
  );
}

async function listRenames(shell: Shell, base: string, tree: string): Promise<Map<string, string>> {
  const { stdout } = await shell.attempt([
    "git",
    "diff-tree",
    "-r",
    "-z",
    "--name-status",
    "--find-renames",
    "--diff-filter=R",
    base,
    tree,
  ]);
  const parts = stdout.split("\0");
  const renames = new Map<string, string>();
  for (let i = 0; i + 2 < parts.length; i += 3) renames.set(parts[i + 1]!, parts[i + 2]!);
  return renames;
}

const isSame = (a: Entry | undefined, b: Entry | undefined) => a?.oid === b?.oid && a?.mode === b?.mode;

function describeConflict(
  path: string,
  { base, ours, theirs }: Stages,
  hasMarkers: boolean,
  [us, them]: [MergeSide, MergeSide],
  message = "The two sides don't fit together here.",
): string {
  if (ours && theirs) {
    const both = base ? "Both changed" : "Both added";
    if (hasMarkers) return `${both} it, and the changes overlap.`;
    if (ours.oid === theirs.oid) return `${both} it, but only one side made it executable.`;
    if (ours.mode === SYMLINK) return `${both} this link.`;
    return `${both} this file, and it can't be merged line by line.`;
  }
  // A file and a folder with the same name, for example. Git gave one of them another name.
  if ([us, them].some(({ label }) => path.includes(`~${label}`))) return message;
  if (base && ours) return `Deleted by ${them.who}, and changed or renamed by ${us.who}.`;
  if (base && theirs) return `Deleted by ${us.who}, and changed or renamed by ${them.who}.`;
  return message;
}

/**
 * Merges two trees that were both made from the commit `base`. Whatever one side did is in the
 * result or in `conflicts`. Returns undefined if the sandbox's git is too old.
 */
export async function mergeTrees(
  shell: Shell,
  base: string,
  sides: [MergeSide, MergeSide],
): Promise<TreeMerge | undefined> {
  const merge = await mergeWithGit(shell, base, sides);
  if (!merge) return undefined;

  const [before, ours, theirs, merged] = await Promise.all(
    [base, sides[0].tree, sides[1].tree, merge.tree].map((tree) => listFiles(shell, tree)),
  );
  const conflicts: MergeConflict[] = [];
  const extraFiles = new Map<string, Entry>();
  const keepNextTo = (path: string, { label }: MergeSide, entry: Entry): string => {
    let name = `${path}~${label}`;
    for (let i = 1; merged!.has(name) || extraFiles.has(name); i += 1) name = `${path}~${label}_${i}`;
    extraFiles.set(name, entry);
    return name;
  };

  for (const [path, stages] of merge.stages) {
    const { ours: mine, theirs: other } = stages;
    // Both sides moved it, so the places it went to are listed as well.
    if (!mine && !other) continue;
    const result = merged!.get(path);
    // Git keeps one side's contents when it can't write both into the file. The mode may still be
    // the other side's.
    const isMine = result?.oid === mine?.oid;
    const hasMarkers = !isMine && result?.oid !== other?.oid;
    const otherVersion =
      mine && other && !hasMarkers && mine.oid !== other.oid
        ? keepNextTo(path, sides[isMine ? 1 : 0], isMine ? other : mine)
        : undefined;
    const problem = describeConflict(path, stages, hasMarkers, sides, merge.messages.get(path));
    conflicts.push({ path, problem, ...(otherVersion ? { otherVersion } : {}) });
  }

  const moved: MovedChanges[] = [];
  const oidsIn = (...trees: Array<Map<string, Entry>>) =>
    new Set(trees.flatMap((tree) => [...tree.values()].map((entry) => entry.oid)));
  const originals = oidsIn(before!, ours!, theirs!);
  const kept = oidsIn(merged!, extraFiles);
  const [ourRenames, theirRenames] = await Promise.all(sides.map(({ tree }) => listRenames(shell, base, tree)));
  for (const [stage, side, mine, renames, otherStage, other, others, otherRenames] of [
    ["ours", sides[0], ours!, ourRenames!, "theirs", sides[1], theirs!, theirRenames!],
    ["theirs", sides[1], theirs!, theirRenames!, "ours", sides[0], ours!, ourRenames!],
  ] as const) {
    const movedFrom = new Map([...renames].map(([from, to]) => [to, from]));
    for (const [path, entry] of mine) {
      const original = before!.get(path);
      if (isSame(original, entry)) continue;
      const isHere = merged!.has(path) || merge.stages.has(path);
      if (!isHere) {
        // Git reports a file under another name when a folder or a link has taken its own.
        const isReported = [...merge.stages.keys()].some((name) => name.startsWith(`${path}~${side.label}`));
        if (!original || isReported) continue;
      }
      const to = isHere ? path : otherRenames.get(path);
      if (!to) {
        conflicts.push({ path, problem: `Deleted by ${other.who}, and changed by ${side.who}.` });
        continue;
      }
      // Git can drop a version without listing it. If both sides moved a file here, it first merges
      // each with its other version, and takes one of the two when it can't. And it can miss that
      // both sides have a new file here, if one moved it from where the other now has a link.
      const stages = merge.stages.get(to);
      const used = stages ? stages[isHere ? stage : otherStage]?.oid : merged!.get(to)?.oid;
      const isTheirEdit = !stages && (original || used === others.get(movedFrom.get(path) ?? "")?.oid);
      if (!isTheirEdit && used !== entry.oid && (!used || originals.has(used)) && !kept.has(entry.oid)) {
        const problem =
          to === path
            ? `Another file got this name too. The version from ${side.who} is next to it.`
            : `The changes ${side.who} made to ${path} don't fit in this file.`;
        conflicts.push({ path: to, problem, otherVersion: keepNextTo(to, side, entry) });
      } else if (!isHere) {
        moved.push({ from: path, to });
      }
    }
  }

  if (extraFiles.size === 0) return { tree: merge.tree, conflicts, moved };
  await shell.run(["git", "read-tree", merge.tree], { ownIndex: true });
  for (const [path, { mode, oid }] of extraFiles) {
    await shell.run(["git", "update-index", "--add", "--cacheinfo", mode, oid, path], { ownIndex: true });
  }
  return { tree: await shell.run(["git", "write-tree"], { ownIndex: true }), conflicts, moved };
}

/**
 * Finds what a merge with conflicts put in the workspace and nobody has cleaned up, in a run's
 * changes. Returns a warning, or undefined if there's nothing left.
 */
export function describeLeftoverConflicts(changes: {
  patch: Uint8Array;
  /** Changed files that aren't in the patch. */
  otherPaths: string[];
}): string | undefined {
  const files = splitPatch(changes.patch).filter((f) => f.change !== "deleted");
  const copies = [...files.map((f) => f.path), ...changes.otherPaths].filter((path) => SECOND_VERSION.test(path));
  const marked = files
    .filter((f) => !f.binary && ADDED_MARKER.test(f.patch.toString("latin1")))
    .map((f) => f.path);
  if (copies.length === 0 && marked.length === 0) return undefined;

  const list = (paths: string[]) =>
    paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return [
    "Merging a child run's changes left conflicts that aren't resolved.",
    ...(copies.length > 0 ? [`Second versions of files: ${list(copies)}.`] : []),
    ...(marked.length > 0 ? [`Files with conflict markers: ${list(marked)}.`] : []),
    "They're part of this run's changes, and of its pull request if it opens one. Reply to have the agent resolve them.",
  ].join(" ");
}
