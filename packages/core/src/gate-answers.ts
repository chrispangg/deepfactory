import type { GateRecord } from "@deepagentsdk/factory-protocol";
import type { BlueprintEdge, ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import type { TransitionDecision } from "./evaluator.ts";

const APPROVALS = new Set(["approve", "approved", "yes", "ok", "okay", "lgtm"]);

const SEND_BACKS = new Set([
  "revise",
  "revision",
  "revisions",
  "needs-revision",
  "changes",
  "changes-requested",
  "request-changes",
  "needs-changes",
  "reject",
  "rejected",
  "decline",
  "declined",
  "deny",
  "denied",
  "not-approved",
  "disapproved",
]);

/** These also answer ordinary questions, so a condition that quotes one decides what it means. */
const PLAIN_REFUSALS = new Set(["no", "no-go"]);

const SEND_BACK_CONDITION =
  /(?<!\b(?:no|not|without|never)\s+(?:further\s+|more\s+)?)\b(?:revis(?:e|ed|ion|ions)|reject(?:s|ed|ion)?|den(?:y|ied)|declined?|not approved|disapproved|requests? changes|requested changes|changes (?:are |were )?requested|needs? changes|sent back)\b/i;
const APPROVAL_CONDITION = /\b(?:approv(?:e|es|ed|al)|sign(?:s|ed)?[- ]?off|lgtm)\b|['"](?:yes|ok|okay)['"]/i;

function normalize(answer: string): string {
  return answer
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replaceAll(" ", "-");
}

function quotes(edge: BlueprintEdge, answer: string): boolean {
  const when = (edge.when ?? "").toLowerCase();
  const word = answer.trim().toLowerCase();
  return when.includes(`'${word}'`) || when.includes(`"${word}"`);
}

export function isApproval(answer: string): boolean {
  return APPROVALS.has(normalize(answer));
}

/** Whether an answer asks for the work to be done again, rather than letting it through. */
export function isSendBack(answer: string, edges: BlueprintEdge[]): boolean {
  const word = normalize(answer);
  if (PLAIN_REFUSALS.has(word)) return !edges.some((edge) => quotes(edge, answer));
  return SEND_BACKS.has(word);
}

/**
 * Leaves out conditions about another approval of the same stage, such as "legal said 'revise'",
 * and puts those that name this one first.
 */
export function getEdgesAbout(
  gateName: string,
  edges: BlueprintEdge[],
  gateNames: string[],
): BlueprintEdge[] {
  const names = (edge: BlueprintEdge, gate: string) =>
    new RegExp(`(?<![\\w-])${gate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(edge.when ?? "");
  const own = edges.filter((edge) => names(edge, gateName));
  const general = edges.filter(
    (edge) => !own.includes(edge) && !gateNames.some((gate) => gate !== gateName && names(edge, gate)),
  );
  return [...own, ...general];
}

/**
 * Where a stage's `to` sends work that a person sent back. Only a condition that says so counts,
 * or a plain edge beside one for the approval. Otherwise the stage itself runs again, so that work
 * never moves on past someone who asked for changes.
 */
export function findSendBackEdges(
  stage: ResolvedBlueprintStage,
  gate: Pick<GateRecord, "gateName" | "responseAnswer">,
): BlueprintEdge[] {
  const answer = gate.responseAnswer ?? "";
  const edges = getEdgesAbout(
    gate.gateName,
    stage.to,
    stage.gates.map(({ name }) => name),
  );
  const explicit = edges.filter(
    (edge) => edge.when && (quotes(edge, answer) || SEND_BACK_CONDITION.test(edge.when)),
  );
  if (explicit.length > 0) return explicit;

  const otherwise = edges.find((edge) => !edge.when);
  if (otherwise && edges.some((edge) => APPROVAL_CONDITION.test(edge.when ?? ""))) return [otherwise];
  return [{ stage: stage.name }];
}

export function describeSendBack(
  gate: Pick<GateRecord, "gateName" | "responseAnswer">,
  nextStage: string,
): TransitionDecision {
  return { nextStage, reason: `Approval '${gate.gateName}' was answered '${gate.responseAnswer}'.` };
}
