import {
  getRepoKey,
  type FactorySource,
  type ModelRoute,
  type RunRecord,
  type StateStore,
  type TaskBudget,
  type BlueprintRunRecord,
  type FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import { estimateHighestUse, ModelReplyReader, type ModelPrices } from "./model-usage.ts";
import { describeReachedDayLimit, getSpendingDay, limitRepoTask } from "./repo-budget.ts";
import { describeReachedLimit, resolveTaskLimit, sumTaskUsage, type TaskUsage } from "./task-limit.ts";
import {
  BudgetPolicy,
  repoBudgetFromPolicy,
  resolveTaskLimitWithPolicy,
  type DeploymentBudgets,
  type EffectiveBudgetPolicy,
} from "./budget-policy.ts";

type LimitedTask = Pick<BlueprintRunRecord, "id" | "definitionSource" | "budget">;
type LimitedWorkspace = Pick<FactoryRecord, "id" | "definitionSource">;

/** The task, run, or coordinator workspace that the server asks a model for. */
export type RequestedFor =
  | { task: LimitedTask }
  | { run: RunRecord }
  | { workspace: LimitedWorkspace };

export interface ServerModelRequest {
  api: ModelRoute["api"];
  model: string;
  body: string;
  /** The most the answer may hold. */
  maxTokens: number;
}

/** Counts what a request used. Its highest estimate stays counted if this is never called. */
export type CountReply = (reply: { body: string } | "not charged") => Promise<void>;

export interface UsageLimitsOptions {
  stateStore: StateStore;
  budgets?: DeploymentBudgets;
  modelPrices?: ModelPrices;
}

export function describeUnknownPrice(model: string): string {
  return `DeepFactory doesn't know what '${model}' costs, so a repo's own factory can't use it. The server's owner can add it to 'modelPrices' in runtime.yaml.`;
}

const NOTHING: TaskUsage = { tokens: 0, costUsd: 0 };

function addUsage(a: TaskUsage, b: TaskUsage): TaskUsage {
  return { tokens: a.tokens + b.tokens, costUsd: a.costUsd + b.costUsd };
}

function subtractUsage(a: TaskUsage, b: TaskUsage): TaskUsage {
  return { tokens: a.tokens - b.tokens, costUsd: a.costUsd - b.costUsd };
}

/** What tasks, and the factories of repos, have used and may use. */
export class UsageLimits {
  private readonly stateStore: StateStore;
  private readonly budgetPolicy: BudgetPolicy;
  private readonly modelPrices?: ModelPrices;

  constructor({ stateStore, budgets, modelPrices }: UsageLimitsOptions) {
    this.stateStore = stateStore;
    this.budgetPolicy = new BudgetPolicy({ stateStore, deploymentBudgets: budgets });
    this.modelPrices = modelPrices;
  }

  /** The deployment-level ceilings passed at startup. */
  getDeploymentBudgets(): DeploymentBudgets {
    return this.budgetPolicy.getDeploymentBudgets();
  }

  /** One effective policy from deployment ceilings + saved admin settings, used for execution. */
  async getEffectivePolicy(): Promise<EffectiveBudgetPolicy> {
    return this.budgetPolicy.getEffectivePolicy();
  }

  /** What a task has used, and the limit that applies to it. */
  async getTaskUsage(task: LimitedTask) {
    const policy = await this.getEffectivePolicy();
    const usage = await this.getUsage({ task });
    const limit = this.limitWithPolicy(policy, task);
    const dayLimit = await this.findReachedDayLimitWith(policy, task.definitionSource);
    const reachedLimit = describeReachedLimit(usage, limit) ?? dayLimit;
    if (!reachedLimit) return { usage, limit };
    // A retry can replace a request or saved default, but cannot lift these ceilings.
    const deployment = resolveTaskLimit(this.getDeploymentBudgets());
    const ceiling = task.definitionSource ? limitRepoTask(deployment, repoBudgetFromPolicy(policy)) : deployment;
    return { usage, limit, reachedLimit, hardLimitReached: Boolean(dayLimit || describeReachedLimit(usage, ceiling)) };
  }

  private limitWithPolicy(
    policy: EffectiveBudgetPolicy,
    subject?: Pick<LimitedTask, "budget" | "definitionSource">,
  ): TaskBudget {
    const limit = resolveTaskLimitWithPolicy(policy, subject?.budget);
    return subject?.definitionSource
      ? limitRepoTask(limit, repoBudgetFromPolicy(policy))
      : limit;
  }

  /** The whole-task limit that applies now, including any saved settings and deployment ceilings. */
  async resolveTaskLimit(task?: Pick<LimitedTask, "budget" | "definitionSource">): Promise<TaskBudget> {
    return this.limitWithPolicy(await this.budgetPolicy.getEffectivePolicy(), task);
  }

  // Preserve deployment quotas on standalone runs and workspaces. A saved Blueprint
  // default must never become an aggregate limit on an entire Factory Manager workspace.
  async resolveStandaloneLimit(source?: FactorySource): Promise<TaskBudget> {
    const limit = resolveTaskLimit(this.getDeploymentBudgets());
    if (!source) return limit;
    return limitRepoTask(limit, repoBudgetFromPolicy(await this.getEffectivePolicy()));
  }

  private subjectLimit(policy: EffectiveBudgetPolicy, top: RequestedFor): TaskBudget {
    if ("task" in top) return this.limitWithPolicy(policy, top.task);
    return limitRepoTask(resolveTaskLimit(this.getDeploymentBudgets()), repoBudgetFromPolicy(policy));
  }

  /** Says that a repo's factory has spent all it may today, or returns undefined. */
  async findReachedDayLimit(source: FactorySource | undefined): Promise<string | undefined> {
    if (!source) return undefined;
    const policy = await this.budgetPolicy.getEffectivePolicy();
    return this.findReachedDayLimitWith(policy, source);
  }

  private async findReachedDayLimitWith(
    policy: EffectiveBudgetPolicy,
    source: FactorySource | undefined,
  ): Promise<string | undefined> {
    if (!source) return undefined;
    const spent = await this.stateStore.addRepoSpending(getRepoKey(source), getSpendingDay(), 0);
    return describeReachedDayLimit(`${source.owner}/${source.name}`, spent, repoBudgetFromPolicy(policy));
  }

  /** Says why the task that a run belongs to, at any depth, or its repo may use no more. */
  async findReachedLimit(run: RunRecord): Promise<string | undefined> {
    const top = await this.findTop({ run });
    if ("run" in top && !top.run.definitionSource) return undefined;
    const work = "task" in top ? top.task : "workspace" in top ? top.workspace : top.run;
    const policy = await this.budgetPolicy.getEffectivePolicy();
    return (
      describeReachedLimit(await this.getUsage(top), this.subjectLimit(policy, top)) ??
      (await this.findReachedDayLimitWith(policy, work.definitionSource))
    );
  }

  /**
   * Counts a request that the server makes for a repo's own factory, before it's sent: the most it can
   * use is set aside, so that several at once can't pass a limit together. Says why it can't be sent
   * if that could pass a limit, or if nobody knows the price. Other factories' requests don't count.
   */
  async openRequest(
    requestedFor: RequestedFor,
    { api, model, body, maxTokens }: ServerModelRequest,
  ): Promise<{ refusal: string } | { count: CountReply } | undefined> {
    const top = await this.findTop(requestedFor);
    const subject = "task" in top ? top.task : "workspace" in top ? top.workspace : top.run;
    const { id, definitionSource } = subject;
    if (!definitionSource) return undefined;

    const highest = estimateHighestUse(model, body, maxTokens, this.modelPrices);
    if (!highest) return { refusal: describeUnknownPrice(model) };

    const repo = getRepoKey(definitionSource);
    const day = getSpendingDay();
    const add = async (use: TaskUsage) => {
      const [task, spentUsd] = await Promise.all([
        this.stateStore.addServerModelUsage(id, use),
        this.stateStore.addRepoSpending(repo, day, use.costUsd),
      ]);
      return { task, spentUsd };
    };
    const policy = await this.budgetPolicy.getEffectivePolicy();
    const repoBudget = repoBudgetFromPolicy(policy);
    const limit = this.subjectLimit(policy, top);
    const runs = await this.getRunUsage(top);
    const usage = addUsage(runs, await this.stateStore.addServerModelUsage(id, NOTHING));
    const spentUsd = await this.stateStore.addRepoSpending(repo, day, 0);
    const name = `${definitionSource.owner}/${definitionSource.name}`;
    const findRefusal = (task: TaskUsage, dayUsd: number): string | undefined => {
      if (task.tokens > limit.maxTaskTokens! || task.costUsd > limit.maxTaskCostUsd!) {
        return describeReachedLimit(usage, limit) ?? "The request could take its task over the limit.";
      }
      if (dayUsd <= repoBudget.maxDayCostUsd) return undefined;
      return (
        describeReachedDayLimit(name, spentUsd, repoBudget) ??
        `The request could take the factory of ${name} over its limit for the day.`
      );
    };
    // Nothing is set aside for a request that's too large, because that could stop the repo's runs.
    const tooLarge = findRefusal(addUsage(usage, highest), spentUsd + highest.costUsd);
    if (tooLarge) return { refusal: tooLarge };

    const reserved = await add(highest);
    const refusal = findRefusal(addUsage(runs, reserved.task), reserved.spentUsd);
    if (refusal) {
      await add(subtractUsage(NOTHING, highest));
      return { refusal };
    }

    return {
      count: async (reply) => {
        const used = { ...NOTHING };
        if (reply !== "not charged") {
          const reader = new ModelReplyReader(api, { model, estimatedTokens: highest.inputTokens }, this.modelPrices);
          reader.readBody(reply.body);
          const call = reader.finish();
          if (call) {
            used.tokens = call.usage.inputTokens + call.usage.outputTokens;
            used.costUsd = call.usage.costUsd ?? highest.costUsd;
          }
        }
        await add(subtractUsage(used, highest));
      },
    };
  }

  private async getUsage(top: RequestedFor): Promise<TaskUsage> {
    const runs = await this.getRunUsage(top);
    const { id, definitionSource } = "task" in top ? top.task : "workspace" in top ? top.workspace : top.run;
    return definitionSource ? addUsage(runs, await this.stateStore.addServerModelUsage(id, NOTHING)) : runs;
  }

  /** What the agents used, without the server's own requests. */
  private async getRunUsage(top: RequestedFor): Promise<TaskUsage> {
    if ("task" in top) return sumTaskUsage(await this.stateStore.listRunTree(top.task.id));
    if ("workspace" in top) {
      return sumTaskUsage(await this.stateStore.listRuns({ factoryId: top.workspace.id, limit: 1000 }));
    }
    return sumTaskUsage([top.run, ...(await this.stateStore.listRuns({ parentRunId: top.run.id, limit: 1000 }))]);
  }

  /** The task that a run belongs to, at any depth, or else its first run. */
  private async findTop(requestedFor: RequestedFor): Promise<RequestedFor> {
    if ("task" in requestedFor || "workspace" in requestedFor) return requestedFor;
    let top = requestedFor.run;
    while (!top.blueprintRunId && top.parentRunId) {
      const parent = await this.stateStore.getRun(top.parentRunId);
      if (!parent) break;
      top = parent;
    }
    const task = top.blueprintRunId ? await this.stateStore.getBlueprintRun(top.blueprintRunId) : null;
    return task ? { task } : { run: top };
  }
}
