import type { EventRecord, RunRecord } from "../../../types/api";
import { type ChatSource, runsOf } from "./chat-source";

/** How long to wait for more news before loading again, because changes often come together. */
export const RELOAD_DELAY_MS = 150;

/** Events that also change a run, message or approval, which only a reload can show. */
const RELOAD_KINDS = new Set([
  "user_message",
  "run_status",
  "run_completed",
  "subagent_started",
  "subagent_completed",
  "stage_transition",
  "gate_opened",
  "gate_answered",
  // Dynamic workflow jobs live on run detail (`workflowJobs`); reloading reconciles them.
  "workflow_job_started",
  "workflow_phase",
  "workflow_log",
  "workflow_step_started",
  "workflow_step_completed",
  "workflow_job_completed",
]);

export const STREAM_TYPES = [
  "connected",
  "event",
  "run_updated",
  "message_updated",
  "blueprint_run_updated",
  "gate_opened",
  "gate_answered",
  "question_opened",
  "question_answered",
] as const;
export type StreamType = (typeof STREAM_TYPES)[number];

export interface StreamMessage {
  blueprintRunId?: string;
  runId?: string;
  seq?: number;
  ts: string;
  payload: unknown;
}

/** What to do about a message: add an event to the chat, load it again, or nothing. */
export type LiveChange =
  | { kind: "add"; record: EventRecord }
  | { kind: "reload"; hasNewSubAgents?: boolean }
  | null;

/** The path of the stream that has everything about a chat. */
export function getStreamPath(source: ChatSource): string {
  return source.kind === "task"
    ? `/api/events/stream?${new URLSearchParams({ blueprintRunId: source.detail.task.id, schema: "2" }).toString()}`
    : `/api/v1/runs/${encodeURIComponent(source.detail.run.id)}/stream?schema=2`;
}

/** Reads one message of the stream. The stream also carries other people's work. */
export function readStreamMessage(source: ChatSource, type: StreamType, message: StreamMessage): LiveChange {
  // Anything sent between the last load and this connection, or while it was down, was missed.
  if (type === "connected") return { kind: "reload" };

  const blueprintRunId = source.kind === "task" ? source.detail.task.id : undefined;
  const runIds = new Set(runsOf(source).map((run) => run.id));
  const isOurs =
    (blueprintRunId !== undefined && message.blueprintRunId === blueprintRunId) ||
    (message.runId !== undefined && runIds.has(message.runId));

  if (type === "run_updated") {
    const run = message.payload as RunRecord;
    const isChild = run.parentRunId !== undefined && runIds.has(run.parentRunId);
    if (isChild) return { kind: "reload", hasNewSubAgents: true };
    return isOurs || (blueprintRunId !== undefined && run.blueprintRunId === blueprintRunId) ? { kind: "reload" } : null;
  }
  if (!isOurs) return null;
  if (type !== "event") return { kind: "reload" };

  // Steps of a task arrive wrapped with their run and step name. A run on its own doesn't.
  const payload = message.payload as { event?: EventRecord["event"]; stageName?: string };
  const event = payload.event ?? (message.payload as EventRecord["event"]);
  const { seq, runId, ts } = message;
  // A step that isn't loaded yet has no name to show its work under.
  const isKnownRun = runId === undefined || runIds.has(runId);
  if (seq !== undefined && isKnownRun && !RELOAD_KINDS.has(event.kind)) {
    return { kind: "add", record: { seq, runId, ts, event, stageName: payload.stageName } };
  }
  // A run's stream starts by replaying every event it has, which the load already covers.
  const isReplayed =
    seq !== undefined && source.kind === "run" && source.events.some((record) => record.seq === seq);
  return isReplayed ? null : { kind: "reload" };
}
