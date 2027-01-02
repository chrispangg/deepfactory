import type { ChatApi, ChatSource } from "./chat-source";
import { buildChat, type Chat } from "./build-chat";
import type { EventRecord, RunDetailResponse, RunRecord, WorkflowStepStatus } from "../../../types/api";

export interface ResolvedWorkflowTranscript {
  kind: "planned" | "step";
  error?: string;
  label: string;
  workerLabel: string;
  jobId?: string;
  planRevision?: number;
  ordinal?: number;
  stepId?: string;
  childRunId?: string;
  stepStatus?: WorkflowStepStatus;
  nodeId?: string;
}

export interface WorkflowTranscriptData {
  source: ChatSource;
  chat: Chat;
  run?: RunRecord;
}

export function isWorkflowTranscriptRunActive(run: RunRecord | undefined): boolean {
  return (
    run?.status === "running" ||
    run?.status === "queued" ||
    run?.status === "paused_on_gate" ||
    run?.status === "cancelling"
  );
}

/**
 * Cached child transcripts are reused once the child is settled; an active child reloads on every
 * workflow reload or poll tick so its chat content keeps up live.
 */
export function shouldReloadWorkflowTranscript(cached: WorkflowTranscriptData | undefined): boolean {
  return !cached || isWorkflowTranscriptRunActive(cached.run);
}

/** Builds a read-only child transcript from run detail + events. */
export function buildWorkflowTranscriptData(
  detail: RunDetailResponse,
  events: EventRecord[],
): WorkflowTranscriptData {
  const source: ChatSource = { kind: "run", detail, events, loadedAt: Date.now() };
  return { source, chat: buildChat(source), run: detail.run };
}

/** Loads one child run's detail and events for the workflow transcript panel. */
export async function loadWorkflowTranscript(
  api: Pick<ChatApi, "getRunDetail" | "getRunEvents">,
  runId: string,
): Promise<WorkflowTranscriptData> {
  const detail = await api.getRunDetail(runId);
  const { events } = await api.getRunEvents(runId);
  return buildWorkflowTranscriptData(detail, events);
}
