import type { NormalizedTriggerEvent, TaskRecord } from "@specfoundry/protocol";
import type { CompiledFactory, ResolvedAutomation } from "@specfoundry/spec";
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
  task: TaskRecord;
  outcome?: RunTaskOutcome;
}

export interface AutomationDispatcherOptions {
  factory: CompiledFactory;
  orchestrator: BlueprintOrchestrator;
  /** Run tasks synchronously during dispatch (useful for tests & CLI). Default true. */
  runSync?: boolean;
  onTaskUpdated?: (outcome: RunTaskOutcome) => void;
}

export class AutomationDispatcher {
  private readonly factory: CompiledFactory;
  private readonly orchestrator: BlueprintOrchestrator;
  private readonly runSync: boolean;
  private readonly onTaskUpdated?: (outcome: RunTaskOutcome) => void;

  constructor(options: AutomationDispatcherOptions) {
    this.factory = options.factory;
    this.orchestrator = options.orchestrator;
    this.runSync = options.runSync ?? true;
    this.onTaskUpdated = options.onTaskUpdated;
  }

  findMatchingAutomations(event: NormalizedTriggerEvent): ResolvedAutomation[] {
    const matched: ResolvedAutomation[] = [];
    for (const automation of Object.values(this.factory.automations)) {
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
    const automation = this.factory.automations[automationName];
    if (!automation) {
      throw new Error(
        `Unknown automation '${automationName}'. Available: ${
          Object.keys(this.factory.automations).join(", ") || "none"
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
    const task = await this.orchestrator.startTask(this.factory, {
      prompt,
      triggerSource: `automation:${automation.name}:${event.provider}:${event.event}`,
      triggerPayload: event.payload,
      ...(automation.target.kind === "stage" ? { startStage: automation.target.stage } : {}),
    });

    if (!this.runSync) {
      void this.orchestrator.runUntilBlocked(task.id).then((outcome) => {
        this.onTaskUpdated?.(outcome);
      });
      return { automationName: automation.name, task };
    }

    const outcome = await this.orchestrator.runUntilBlocked(task.id);
    this.onTaskUpdated?.(outcome);
    return { automationName: automation.name, task: outcome.task, outcome };
  }
}
