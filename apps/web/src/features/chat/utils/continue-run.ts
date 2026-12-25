import type { RunRepoSpec } from "@/types/api";
import type { Chat } from "./build-chat";

export interface ContinuePayload {
  prompt: string;
  title?: string;
  repo?: RunRepoSpec;
  factory?: "repo" | "server";
  triggerSource: string;
}

/**
 * A finished Blueprint can't take replies, so the message starts a new run. With a PR, that run
 * works on the PR's branch under the same title, because the server names the PR after the run. Only
 * the step name the server puts in front ("[handoff] ...") is left out. The new run uses the same
 * factory, as it is now.
 */
export function buildContinuePayload(chat: Chat, prompt: string): ContinuePayload {
  const base = { prompt, triggerSource: "web" };
  const { prRun } = chat;
  const factory = chat.usesRepoFactory ? "repo" : "server";
  if (prRun?.repoSpec) {
    return {
      ...base,
      title: prRun.title?.replace(`[${prRun.stageName}] `, ""),
      repo: {
        ...prRun.repoSpec,
        workingBranch: prRun.gitOutcome?.branchName ?? prRun.repoSpec.workingBranch,
      },
      factory,
    };
  }
  if (!chat.repoSpec) return base;
  // Nothing was pushed, so there is no branch to carry on from.
  const { workingBranch: _workingBranch, ...repo } = chat.repoSpec;
  return { ...base, repo, factory };
}

/** `agent` is what the new run would use. Leave it out when the server doesn't say. */
export function describeContinue(chat: Chat, agent = "the agent"): string {
  const who = agent.charAt(0).toUpperCase() + agent.slice(1);
  if (chat.prRun?.repoSpec) {
    const pr = chat.request.pr?.number ? `PR #${chat.request.pr.number}` : "the same PR";
    return `This starts a new run that updates ${pr}. ${who} sees the code but not this chat.`;
  }
  return chat.repoSpec
    ? `This starts a new run in the same repository. ${who} doesn't see this chat or its changes.`
    : `This starts a new run. ${who} doesn't see this chat.`;
}
