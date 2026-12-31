import type { GateNotifier, GateRecord, BlueprintRunSummary } from "@deepagentsdk/factory-protocol";
import type { FetchLike } from "./managed-identity.ts";

export interface TeamsGateNotifierOptions {
  /** Microsoft Teams Workflow / Incoming Webhook URL. */
  webhookUrl: string;
  /** Optional public Control Plane URL to deep-link reviewers into the Gate Inbox. */
  controlPlaneUrl?: string;
  fetchImpl?: FetchLike;
}

export function buildTeamsGateOpenedCard(
  gate: GateRecord,
  task: BlueprintRunSummary,
  controlPlaneUrl?: string,
): Record<string, unknown> {
  const actions: Array<Record<string, unknown>> = [];
  if (controlPlaneUrl) {
    actions.push({
      type: "Action.OpenUrl",
      title: "Review in DeepFactory Gate Inbox",
      url: `${controlPlaneUrl.replace(/\/+$/, "")}/`,
    });
  }

  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: `Human Gate Open: ${gate.gateName}`,
              weight: "Bolder",
              size: "Medium",
              color: "Warning",
            },
            {
              type: "FactSet",
              facts: [
                { title: "Factory", value: task.factoryName },
                { title: "Task", value: task.id },
                { title: "Stage", value: gate.stageName },
                { title: "Gate ID", value: gate.id },
              ],
            },
            {
              type: "TextBlock",
              text: gate.prompt,
              wrap: true,
            },
            {
              type: "TextBlock",
              text: `Expected outputs: ${gate.expectedOutputs}`,
              isSubtle: true,
              wrap: true,
              size: "Small",
            },
          ],
          ...(actions.length > 0 ? { actions } : {}),
        },
      },
    ],
  };
}

/**
 * Microsoft Teams Adaptive Card GateNotifier for cloud human-in-the-loop approvals.
 */
export class TeamsGateNotifier implements GateNotifier {
  readonly id = "microsoft-teams";
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: TeamsGateNotifierOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async notifyGateOpened(gate: GateRecord, task: BlueprintRunSummary): Promise<void> {
    const payload = buildTeamsGateOpenedCard(gate, task, this.options.controlPlaneUrl);
    const res = await this.fetchImpl(this.options.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`TeamsGateNotifier failed (${res.status}): ${await res.text()}`);
    }
  }

  async notifyGateResolved(gate: GateRecord, task: BlueprintRunSummary): Promise<void> {
    const payload = {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "TextBlock",
                text: `Gate Resolved: ${gate.gateName} -> ${gate.responseAnswer ?? "answered"}`,
                weight: "Bolder",
                color: "Good",
              },
              {
                type: "TextBlock",
                text: `Task ${task.id} (${task.factoryName}) resumed${
                  gate.answeredBy ? ` by ${gate.answeredBy}` : ""
                }.${gate.responseNote ? ` Note: ${gate.responseNote}` : ""}`,
                wrap: true,
              },
            ],
          },
        },
      ],
    };
    const res = await this.fetchImpl(this.options.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`TeamsGateNotifier resolve failed (${res.status}): ${await res.text()}`);
    }
  }
}
