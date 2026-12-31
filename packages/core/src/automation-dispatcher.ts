import type {
  NormalizedTriggerEvent,
  RunRecord,
  RunRepoSpec,
  BlueprintRunRecord,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedAutomation } from "@deepagentsdk/factory-spec";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import type { BlueprintOrchestrator, RunTaskOutcome } from "./orchestrator.ts";

function getPayloadValue(payload: Record<string, unknown>, key: string): unknown {
  if (key in payload) return payload[key];
  if (!key.includes(".")) return undefined;
  let cur: unknown = payload;
  for (const part of key.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (value === undefined || value === null) return [];
  return [String(value)];
}

/**
 * Evaluates Open Factory Spec trigger `filter` predicates with AND semantics:
 * every declared key must match the incoming payload.
 */
export function matchesTriggerFilter(
  filter: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (!filter) return true;

  for (const [key, expected] of Object.entries(filter)) {
    const actual = getPayloadValue(payload, key);

    // Array shorthand: e.g. `repos: ["acme-eng/storefront", "acme-eng/payments-api"]`
    if (Array.isArray(expected)) {
      const expectedSet = new Set(expected.map(String));
      const actualValues = toStringArray(actual);
      if (!actualValues.some((v) => expectedSet.has(v))) {
        return false;
      }
      continue;
    }

    // Operator object: `{ in, notIn, eq, neq, contains }`
    if (typeof expected === "object" && expected !== null) {
      const ops = expected as Record<string, unknown>;
      const actualValues = toStringArray(actual);

      if ("in" in ops && Array.isArray(ops.in)) {
        const allowed = new Set(ops.in.map(String));
        if (!actualValues.some((v) => allowed.has(v))) return false;
      }
      if ("notIn" in ops && Array.isArray(ops.notIn)) {
        const blocked = new Set(ops.notIn.map(String));
        if (actualValues.some((v) => blocked.has(v))) return false;
      }
      if ("eq" in ops && actual !== ops.eq) {
        return false;
      }
      if ("neq" in ops && actual === ops.neq) {
        return false;
      }
      if ("contains" in ops && typeof ops.contains === "string") {
        const haystack = typeof actual === "string" ? actual : JSON.stringify(actual ?? "");
        if (!haystack.includes(ops.contains)) return false;
      }
      continue;
    }

    // Scalar equality
    if (actual !== expected) return false;
  }

  return true;
}

export function formatTriggerPrompt(
  automation: ResolvedAutomation,
  event: NormalizedTriggerEvent,
): string {
  const summaryLines = [
    automation.prompt.trim(),
    "",
    `Trigger Source: ${event.provider} (${event.event})`,
    `Delivery ID: ${event.deliveryId}`,
  ];

  const issue = event.payload.issue as
    | { number?: number; title?: string; html_url?: string; body?: string }
    | undefined;
  if (issue?.title) {
    summaryLines.push(
      `GitHub Issue #${issue.number ?? "?"}: ${issue.title}${
        issue.html_url ? ` (${issue.html_url})` : ""
      }`,
    );
    if (issue.body) summaryLines.push(`Description:\n${issue.body}`);
  } else {
    summaryLines.push(`Payload:\n${JSON.stringify(event.payload, null, 2)}`);
  }

  return summaryLines.join("\n");
}

export interface DispatchedAutomationResult {
  automationName: string;
  mode?: "task" | "run";
  task?: BlueprintRunRecord;
  outcome?: RunTaskOutcome;
  run?: RunRecord;
}

export interface AutomationDispatcherOptions {
  /** The server's current factory, which can change while it runs. */
  getFactory: () => CompiledFactory;
  orchestrator: BlueprintOrchestrator;
  /** Optional CloudAgentRunEngine for automations configured with `extensions["x-mode"] === "run"`. */
  runEngine?: CloudAgentRunEngine;
  /** Run tasks/runs synchronously during dispatch (useful for tests & CLI). Default true. */
  runSync?: boolean;
  onTaskUpdated?: (outcome: RunTaskOutcome) => void;
  onRunUpdated?: (run: RunRecord) => void;
}

function isRunModeAutomation(automation: ResolvedAutomation): boolean {
  const ext = automation.extensions;
  if (!ext) return false;
  return ext["x-mode"] === "run" || ext.mode === "run";
}

function parseOwnerRepoPair(value: unknown): { owner: string; name: string } | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (typeof candidate !== "string") return null;
  const parts = candidate.trim().replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], name: parts[1] };
}

function resolveAutomationRepoSpec(
  automation: ResolvedAutomation,
  event: NormalizedTriggerEvent,
): RunRepoSpec | undefined {
  const ext = automation.extensions ?? {};
  const autoCreatePr = Boolean(ext["x-auto-pr"] ?? ext.autoCreatePr ?? false);
  const prDraft = ext["x-pr-draft"] !== undefined ? Boolean(ext["x-pr-draft"]) : true;

  const payload = event.payload;
  const repository = payload.repository as
    | {
        full_name?: string;
        owner?: { login?: string };
        name?: string;
        default_branch?: string;
      }
    | undefined;
  const pr = payload.pull_request as
    | { base?: { ref?: string }; head?: { ref?: string } }
    | undefined;

  const payloadPair =
    parseOwnerRepoPair(repository?.full_name) ??
    (repository?.owner?.login && repository?.name
      ? { owner: repository.owner.login, name: repository.name }
      : null) ??
    parseOwnerRepoPair(payload.repo) ??
    parseOwnerRepoPair(payload.repos);

  const explicitCloneUrl =
    typeof payload.cloneUrl === "string" && payload.cloneUrl.trim()
      ? payload.cloneUrl.trim()
      : undefined;

  const baseBranch =
    (typeof payload.baseBranch === "string" ? payload.baseBranch : undefined) ??
    pr?.base?.ref ??
    repository?.default_branch ??
    (typeof payload.branch === "string" ? payload.branch : undefined);

  const workingBranch =
    (typeof payload.headBranch === "string" ? payload.headBranch : undefined) ??
    pr?.head?.ref;

  if (payloadPair || explicitCloneUrl) {
    return {
      codeForge: "github",
      ...(payloadPair ? { owner: payloadPair.owner, name: payloadPair.name } : {}),
      ...(explicitCloneUrl ? { cloneUrl: explicitCloneUrl } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(workingBranch ? { workingBranch } : {}),
      autoCreatePr,
      prDraft,
    };
  }

  const fallback =
    automation.target.kind === "worker" ? automation.target.requiredRepos[0] : undefined;
  if (fallback) {
    const forge = fallback.codeForge as RunRepoSpec["codeForge"];
    return {
      codeForge: forge === "gitlab" || forge === "origin" || forge === "bitbucket" ? forge : "github",
      owner: fallback.owner,
      name: fallback.name,
      ...(baseBranch ? { baseBranch } : {}),
      ...(workingBranch ? { workingBranch } : {}),
      autoCreatePr,
      prDraft,
    };
  }

  return undefined;
}

function deriveAutomationExternalRef(event: NormalizedTriggerEvent): string | undefined {
  const payload = event.payload;
  const repo =
    typeof payload.repo === "string"
      ? payload.repo
      : (payload.repository as { full_name?: string } | undefined)?.full_name;
  const prNum =
    typeof payload.prNumber === "number"
      ? payload.prNumber
      : (payload.pull_request as { number?: number } | undefined)?.number;
  const issueNum = (payload.issue as { number?: number } | undefined)?.number;

  if (event.provider === "github" && repo && typeof prNum === "number") {
    return `github:${repo}#${prNum}`;
  }
  if (event.provider === "github" && repo && typeof issueNum === "number") {
    return `github:${repo}#${issueNum}`;
  }
  return event.deliveryId ? `${event.provider}:${event.deliveryId}` : undefined;
}

export class AutomationDispatcher {
  private readonly getFactory: () => CompiledFactory;
  private readonly orchestrator: BlueprintOrchestrator;
  private readonly runEngine?: CloudAgentRunEngine;
  private readonly runSync: boolean;
  private readonly onTaskUpdated?: (outcome: RunTaskOutcome) => void;
  private readonly onRunUpdated?: (run: RunRecord) => void;

  constructor(options: AutomationDispatcherOptions) {
    this.getFactory = options.getFactory;
    this.orchestrator = options.orchestrator;
    this.runEngine = options.runEngine;
    this.runSync = options.runSync ?? true;
    this.onTaskUpdated = options.onTaskUpdated;
    this.onRunUpdated = options.onRunUpdated;
  }

  findMatchingAutomations(event: NormalizedTriggerEvent): ResolvedAutomation[] {
    const matched: ResolvedAutomation[] = [];
    for (const automation of Object.values(this.getFactory().automations)) {
      if (!automation.enabled) continue;
      // If this is a schedule event stamped with a specific automation name, only fire that automation
      if (
        event.provider === "schedule" &&
        typeof event.payload.automation === "string" &&
        event.payload.automation !== automation.name
      ) {
        continue;
      }

      const hits = automation.triggers.some(
        (trigger) =>
          trigger.provider === event.provider &&
          trigger.event === event.event &&
          matchesTriggerFilter(trigger.filter, event.payload),
      );
      if (hits) matched.push(automation);
    }
    return matched;
  }

  async dispatch(event: NormalizedTriggerEvent): Promise<DispatchedAutomationResult[]> {
    const matching = this.findMatchingAutomations(event);
    const results: DispatchedAutomationResult[] = [];

    for (const automation of matching) {
      results.push(await this.runAutomation(automation, event));
    }
    return results;
  }

  async triggerByName(
    automationName: string,
    payload: Record<string, unknown> = {},
  ): Promise<DispatchedAutomationResult> {
    const { automations } = this.getFactory();
    const automation = automations[automationName];
    if (!automation) {
      throw new Error(
        `Unknown automation '${automationName}'. Available: ${
          Object.keys(automations).join(", ") || "none"
        }`,
      );
    }
    const event: NormalizedTriggerEvent = {
      provider: "manual",
      event: "manual_trigger",
      deliveryId: `manual-${automationName}-${Date.now()}`,
      payload,
    };
    return this.runAutomation(automation, event);
  }

  private async runAutomation(
    automation: ResolvedAutomation,
    event: NormalizedTriggerEvent,
  ): Promise<DispatchedAutomationResult> {
    const prompt = formatTriggerPrompt(automation, event);

    if (isRunModeAutomation(automation)) {
      if (!this.runEngine) {
        throw new Error(
          `Automation '${automation.name}' uses run mode (x-mode: run), but no CloudAgentRunEngine is configured.`,
        );
      }
      const repo = resolveAutomationRepoSpec(automation, event);
      const externalRef = deriveAutomationExternalRef(event);
      const workerName = automation.target.kind === "worker" ? automation.target.worker : undefined;
      const runnerName = automation.target.kind === "worker" ? automation.target.runner : undefined;
      const model =
        automation.target.kind === "worker"
          ? automation.target.execution.kind === "model"
            ? automation.target.execution.model
            : automation.target.execution.harness.model
          : undefined;

      const created = await this.runEngine.enqueueRun(
        {
          prompt,
          title: automation.displayName
            ? `${automation.displayName}: ${event.event}`
            : `${automation.name}: ${event.event}`,
          ...(workerName ? { worker: workerName } : {}),
          ...(runnerName ? { runner: runnerName } : {}),
          ...(model ? { model } : {}),
          ...(repo ? { repo } : {}),
          triggerSource: `automation:${automation.name}:${event.provider}:${event.event}`,
          ...(externalRef ? { externalRef } : {}),
        },
        { deferWake: this.runSync },
      );

      if (!this.runSync) {
        return { automationName: automation.name, mode: "run", run: created.run };
      }

      const finalRun = await this.runEngine.executeRun(created.run.id);
      this.onRunUpdated?.(finalRun);
      return { automationName: automation.name, mode: "run", run: finalRun };
    }

    const task = await this.orchestrator.startTask(this.getFactory(), {
      prompt,
      triggerSource: `automation:${automation.name}:${event.provider}:${event.event}`,
      triggerPayload: event.payload,
      ...(automation.target.kind === "stage" ? { startStage: automation.target.stage } : {}),
    });

    if (!this.runSync) {
      void this.orchestrator.runUntilBlocked(task.id).then((outcome) => {
        this.onTaskUpdated?.(outcome);
      });
      return { automationName: automation.name, mode: "task", task };
    }

    const outcome = await this.orchestrator.runUntilBlocked(task.id);
    this.onTaskUpdated?.(outcome);
    return { automationName: automation.name, mode: "task", task: outcome.task, outcome };
  }
}
