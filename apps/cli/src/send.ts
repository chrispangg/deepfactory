import type { RunRepoSpec } from "@deepagentsdk/factory-protocol";
import { canAsk, confirm } from "./ask.ts";
import type { CliIo } from "./cli.ts";
import { CliError } from "./cli-error.ts";
import { type Context, watch } from "./find-work.ts";
import type { Outcome } from "./follow.ts";
import { COMMAND } from "./names.ts";
import type { ChosenServer } from "./remotes.ts";
import { pushBranch, readRepo, type RepoState } from "./repo.ts";
import { UnavailableError } from "./server-api.ts";
import { ambiguousFailureHint, idempotencyKeyForCreate } from "./safety.ts";
import { cleanText, isThisMachine } from "./servers.ts";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function checkPlace(repo: RepoState, server: ChosenServer): void {
  if (repo.isFolder && !isThisMachine(new URL(server.serverUrl))) {
    throw new CliError(`This repo's git remote is a folder on this machine, which ${server.name} can't reach.`, 2, "bad_input");
  }
}

type RepoCheck =
  | { kind: "ok" | "no-branch"; repo: RunRepoSpec; hasToken?: boolean }
  | { kind: "unreadable"; repo: RunRepoSpec; reason: string }
  | { kind: "unknown-host" };

/** Asks whether the server can get the repo, before anything is pushed or started. */
async function checkRepo({ api, flags }: Context, repo: RepoState): Promise<RunRepoSpec> {
  if (repo.isFolder) return { cloneUrl: repo.address };
  const { address, branch, label } = repo;
  const check = await api.request<RepoCheck>("/api/v1/repos/check", { body: { address, branch }, timeoutMs: 90_000 });
  const host = new URL(address).host;
  switch (check.kind) {
    case "unknown-host":
      throw new CliError(`${api.name} isn't set up for ${host}, so it can't get ${label}. Whoever runs the server can add it.`, 2, "bad_input");
    case "unreadable":
      throw new CliError(`${api.name} can't read ${label}: ${cleanText(check.reason)}`, 2, "bad_input");
    case "no-branch":
      if (repo.pushed) throw new CliError(`${api.name} can't find '${cleanText(branch)}' in ${label}. Try again in a moment.`, 2, "bad_input");
      break;
    case "ok":
      if (!check.hasToken && !flags["no-pr"]) {
        throw new CliError(
          `${api.name} has no token for ${host}, so it can't open a pull request. Add one on the server, or use --no-pr.`,
          2,
          "bad_input",
        );
      }
  }
  const { codeForge, owner, name } = check.repo;
  return { codeForge, owner, name };
}

/** The commit to start from. Asks before it pushes, and before it leaves something out. */
async function chooseCommit(io: CliIo, repo: RepoState, isPushedOnly: boolean): Promise<string> {
  const { local, pushed, ahead, uncommittedFiles } = repo;
  const branch = cleanText(repo.branch);
  const gitRemote = cleanText(repo.gitRemote);
  const isPushed = pushed !== undefined && (!local || ahead === 0);

  if (isPushedOnly) {
    if (!pushed) throw new CliError(`'${branch}' isn't on ${gitRemote} yet, so --pushed-only has nothing to send.`, 2, "bad_input");
    const left = [
      ...(isPushed ? [] : [ahead ? count(ahead, "commit") : "your own commits"]),
      ...(uncommittedFiles > 0 ? [count(uncommittedFiles, "uncommitted file")] : []),
    ];
    if (left.length > 0) io.stderr(`Leaving out ${left.join(" and ")}.\n`);
    return isPushed ? (local ?? pushed) : pushed;
  }

  if (pushed && local && ahead === undefined) {
    throw new CliError(
      `Your '${branch}' and the one on ${gitRemote} each have commits that the other doesn't. Pull first, or use --pushed-only to start from the one on ${gitRemote}.`,
      2,
      "bad_input",
    );
  }
  if (uncommittedFiles > 0) {
    const problem = `${count(uncommittedFiles, "changed file")} ${uncommittedFiles === 1 ? "isn't" : "aren't"} committed, so the server won't see ${uncommittedFiles === 1 ? "it" : "them"}.`;
    if (!canAsk()) throw new CliError(`${problem} Commit first, or use --pushed-only.`, 2, "bad_input");
    if (!(await confirm(`${problem} Send without?`))) throw new CliError("Nothing was sent.", 2, "bad_input");
  }
  if (isPushed) return local ?? pushed;

  const problem = ahead
    ? `${count(ahead, "commit")} on '${branch}' ${ahead === 1 ? "isn't" : "aren't"} pushed.`
    : `'${branch}' isn't pushed yet.`;
  if (!canAsk()) throw new CliError(`${problem} Push first${pushed ? ", or use --pushed-only" : ""}.`, 2, "bad_input");
  if (!(await confirm(`${problem} Push to ${gitRemote}?`, { isYes: true }))) throw new CliError("Nothing was sent.", 2, "bad_input");
  pushBranch(repo);
  return local!;
}

export async function send(context: Context, prompt = ""): Promise<number> {
  const { io, api, server, flags } = context;
  await api.requireFeatures("repo-check", "repo-commit");
  const repo = readRepo(typeof flags.branch === "string" ? flags.branch : undefined);
  checkPlace(repo, server);
  const place = await checkRepo(context, repo);
  const commit = await chooseCommit(io, repo, Boolean(flags["pushed-only"]));
  const opensPr = !repo.isFolder && !flags["no-pr"];
  if (repo.isFolder && !flags["no-pr"]) io.stderr("This repo's git remote is a folder, so there won't be a pull request.\n");

  const spec: RunRepoSpec = { ...place, baseBranch: repo.branch, commit, autoCreatePr: opensPr, prDraft: true };
  const { key: idempotencyKey } = idempotencyKeyForCreate(flags);
  const { task } = await api
    .request<{ task: { id: string } }>("/api/tasks?sync=false", {
      body: { prompt, triggerSource: "cli", repo: spec },
      idempotencyKey,
    })
    .catch((err) => {
      if (!(err instanceof UnavailableError)) throw err;
      const retryCommand = `${COMMAND} send ${JSON.stringify(prompt)}${server.sameServer} --idempotency-key ${idempotencyKey}`;
      throw new CliError(
        ambiguousFailureHint(err.message, {
          checkCommand: `${COMMAND} list${server.sameServer}`,
          retryCommand,
          idempotencyKey,
        }),
        2,
        err.kind,
      );
    });

  const url = api.getChatUrl(task.id);
  const isJson = Boolean(flags.json);
  if (!isJson) {
    io.stdout(`Sent to ${api.name}: ${repo.label}, ${cleanText(repo.branch)} at ${commit.slice(0, 7)}\n${task.id}  ${url}\n`);
  }
  if (flags.detach) {
    const outcome: Outcome = { id: task.id, url, state: "queued" };
    if (isJson) io.stdout(`${JSON.stringify(outcome, null, 2)}\n`);
    return 0;
  }
  return watch(context, task.id, { skipsPrompt: true });
}
