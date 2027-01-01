import type { MissingScoreRecord, NormalizedEvent, ScoreRecord } from "@deepagentsdk/factory-protocol";

export function formatNormalizedEvent(event: NormalizedEvent): string {
  switch (event.kind) {
    case "session_init":
      return `[session] ${event.harnessType} session=${event.sessionId}${event.model ? ` model=${event.model}` : ""}`;
    case "tool_use":
      return `[tool] ${event.name} (${event.callId})`;
    case "tool_result":
      return `[tool:${event.isError ? "error" : "ok"}] ${event.callId}: ${event.output.slice(0, 120)}`;
    case "assistant_text":
      return `[assistant] ${event.text}`;
    case "usage":
      return `[usage] in=${event.usage.inputTokens} out=${event.usage.outputTokens}${
        event.usage.cachedInputTokens ? ` cached=${event.usage.cachedInputTokens}` : ""
      }`;
    case "run_completed":
      return `[done:${event.status}]${event.summary ? ` ${event.summary}` : ""}`;
    case "error":
      return `[${event.fatal === false ? "warning" : "error"}:${event.code}] ${event.message}`;
    case "subagent_started":
      return `[subagent:started] ${event.subagentId} ${event.title ?? event.harnessType}`;
    case "subagent_event":
      return `[subagent:${event.subagentId}] ${formatNormalizedEvent(event.event)}`;
    case "subagent_completed":
      return `[subagent:${event.status}] ${event.subagentId}${event.summary ? ` ${event.summary}` : ""}`;
    case "stage_transition":
      return `[stage] ${event.fromStage ?? "start"} -> ${event.toStage}${event.reason ? ` (${event.reason})` : ""}`;
    case "gate_opened":
      return `[gate:open] ${event.gateId} (${event.gateName}): ${event.prompt}`;
    case "gate_answered":
      return `[gate:answered] ${event.gateId} (${event.gateName}): ${event.answer}${event.note ? ` — ${event.note}` : ""}`;
    case "user_message":
      return `[user${event.author ? `:${event.author}` : ""}] ${event.content}`;
    case "run_status":
      return `[status:${event.status}]${event.reason ? ` ${event.reason}` : ""}`;
    case "workflow_job_started":
      return `[workflow:started] ${event.jobId} rev=${event.planRevision} workers=${event.workers.join(",")}`;
    case "workflow_phase":
      return `[workflow:phase] ${event.jobId} ${event.title}`;
    case "workflow_log":
      return `[workflow:log] ${event.jobId} ${event.message}`;
    case "workflow_step_started":
      return `[workflow:step:started] ${event.jobId} #${event.ordinal} ${event.worker}${event.title ? ` (${event.title})` : ""}`;
    case "workflow_step_completed":
      return `[workflow:step:${event.status}] ${event.jobId} #${event.ordinal} ${event.worker}${event.error ? ` ${event.error}` : ""}`;
    case "workflow_job_completed":
      return `[workflow:done:${event.status}] ${event.jobId}${event.error ? ` ${event.error}` : ""}`;
  }
}

export function formatRunScores(
  scores: Array<Pick<ScoreRecord, "scorerName" | "label" | "score" | "passed" | "rationale">> = [],
  missingScores: MissingScoreRecord[] = [],
): string {
  const lines = [
    ...scores.map((s) => `[${s.passed ? "PASS" : "FAIL"}] ${s.scorerName}: ${s.label} (${s.score}) — ${s.rationale}`),
    ...missingScores.map((s) => `[NO SCORE] ${s.scorerName}: ${s.reason}`),
  ];
  return lines.map((line) => `${line}\n`).join("");
}
