import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api-client";
import { getSampleRunDiff, getSampleRunFiles } from "@/lib/sample-data";
import { useLeaseCheck } from "@/lib/use-lease-check";
import type {
  BlueprintGraphPayload,
  EventRecord,
  RunDiffResponse,
  RunFilesResponse,
  RunRecord,
} from "@/types/api";
import { buildChat } from "../utils/build-chat";
import {
  type ChatSource,
  eventKey,
  loadChat,
  loadSampleChat,
  type StepCache,
  withLiveEvents,
} from "../utils/chat-source";

const RELOAD_DELAY_MS = 150;
const RETRY_DELAY_MS = 3_000;

/** Events that also change a run, message or approval, which only a reload can show. */
const RELOAD_KINDS = new Set([
  "user_message",
  "run_status",
  "run_completed",
  "stage_transition",
  "gate_opened",
  "gate_answered",
]);

interface StreamMessage {
  taskId?: string;
  runId?: string;
  seq?: number;
  ts: string;
  payload: unknown;
}

function runsOf(source: ChatSource | null): RunRecord[] {
  if (!source) return [];
  return source.kind === "task" ? source.detail.runs : [source.detail.run];
}

function runIdsOf(source: ChatSource | null): Set<string> {
  return new Set(runsOf(source).map((r) => r.id));
}

export interface Changes {
  diff: RunDiffResponse | null;
  files: RunFilesResponse | null;
  loading: boolean;
}

export function useChat(
  id: string,
  isSampleMode: boolean,
  graph: BlueprintGraphPayload | undefined,
) {
  const [source, setSource] = useState<ChatSource | null>(() =>
    isSampleMode ? loadSampleChat(id) : null,
  );
  const [live, setLive] = useState<EventRecord[]>([]);
  const [error, setError] = useState<{ message: string; notFound: boolean } | null>(null);
  const cacheRef = useRef<StepCache>(new Map());
  const sourceRef = useRef(source);
  sourceRef.current = source;

  /** One load at a time. A request made during a load runs once more after it. */
  const loadRef = useRef<{ active: Promise<void> | null; again: boolean }>({
    active: null,
    again: false,
  });
  const reload = useCallback(
    async ({ fresh = false }: { fresh?: boolean } = {}): Promise<void> => {
      if (isSampleMode) return;
      if (fresh) cacheRef.current.clear();
      const state = loadRef.current;
      state.again = true;
      state.active ??= (async () => {
        while (state.again) {
          state.again = false;
          try {
            const next = await loadChat(id, cacheRef.current);
            setSource(next);
            const events = next.kind === "task" ? next.detail.events : next.events;
            const known = new Set(events.map(eventKey));
            setLive((current) => current.filter((record) => !known.has(eventKey(record))));
            setError(null);
          } catch (err) {
            setError({
              message: err instanceof Error ? err.message : String(err),
              notFound: err instanceof ApiError && err.status === 404,
            });
          }
        }
        state.active = null;
      })();
      await state.active;
    },
    [id, isSampleMode],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  useLeaseCheck(isSampleMode ? undefined : runsOf(source), reload);

  // The event that asked for a failed reload won't come again, so keep trying until one works.
  useEffect(() => {
    if (!error || error.notFound || !sourceRef.current) return;
    const timer = window.setTimeout(() => void reload(), RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [error, reload]);

  // Which stream to follow is known only once the first load says whether this is a task.
  const taskId = source?.kind === "task" ? source.detail.task.id : null;
  const streamUrl = !source
    ? null
    : taskId
      ? `/api/events/stream?${new URLSearchParams({ taskId }).toString()}`
      : `/api/v1/runs/${encodeURIComponent(id)}/stream`;

  useEffect(() => {
    if (isSampleMode || !streamUrl) return;
    const stream = new EventSource(streamUrl);
    let timer: number | undefined;
    const reloadSoon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reload(), RELOAD_DELAY_MS);
    };
    const parse = (event: Event) =>
      JSON.parse((event as MessageEvent<string>).data) as StreamMessage;
    const isOurs = (message: StreamMessage) =>
      (taskId !== null && message.taskId === taskId) ||
      (message.runId !== undefined && runIdsOf(sourceRef.current).has(message.runId));

    // Anything sent between the first load and this connection, or while it was down, was missed.
    stream.addEventListener("connected", reloadSoon);
    // Finds out whether the server is still there. If it isn't, the failed load says so.
    stream.addEventListener("error", reloadSoon);
    stream.addEventListener("event", (raw) => {
      const message = parse(raw);
      if (!isOurs(message)) return;
      // Steps of a task arrive wrapped with their run and step name. A run on its own doesn't.
      const payload = message.payload as { event?: EventRecord["event"]; stageName?: string };
      const event = payload.event ?? (message.payload as EventRecord["event"]);
      const { seq, runId, ts } = message;
      if (seq === undefined || RELOAD_KINDS.has(event.kind)) {
        // A run's stream starts by replaying every event it has, which the load already covers.
        const replayed =
          seq !== undefined &&
          sourceRef.current?.kind === "run" &&
          sourceRef.current.events.some((record) => record.seq === seq);
        if (!replayed) reloadSoon();
        return;
      }
      const record: EventRecord = { seq, runId, ts, event, stageName: payload.stageName };
      setLive((current) =>
        current.some((known) => eventKey(known) === eventKey(record))
          ? current
          : [...current, record],
      );
    });
    stream.addEventListener("run_updated", (raw) => {
      const message = parse(raw);
      const run = message.payload as RunRecord;
      const isChild =
        run.parentRunId !== undefined && runIdsOf(sourceRef.current).has(run.parentRunId);
      // A finished step is only loaded again when its sub-agents change.
      if (isChild) cacheRef.current.clear();
      if (isOurs(message) || (taskId !== null && run.taskId === taskId) || isChild) reloadSoon();
    });
    for (const type of ["message_updated", "task_updated", "gate_opened", "gate_answered"]) {
      stream.addEventListener(type, (raw) => {
        if (isOurs(parse(raw))) reloadSoon();
      });
    }
    return () => {
      window.clearTimeout(timer);
      stream.close();
    };
  }, [isSampleMode, streamUrl, taskId, reload]);

  const current = useMemo(() => (source ? withLiveEvents(source, live) : null), [source, live]);
  const chat = useMemo(() => (current ? buildChat(current, graph) : null), [current, graph]);

  return { source: current, chat, error, reload };
}

/** Loads a run's diff and files, and loads them again when the agent saves a new snapshot. */
export function useChanges(run: RunRecord | undefined, isSampleMode: boolean): Changes {
  const [changes, setChanges] = useState<Changes>({ diff: null, files: null, loading: true });
  const runId = run?.id;
  const snapshotKey = run?.workspaceSnapshotKey;

  useEffect(() => {
    if (!runId) return;
    if (isSampleMode) {
      setChanges({
        diff: getSampleRunDiff(runId),
        files: getSampleRunFiles(runId),
        loading: false,
      });
      return;
    }
    let active = true;
    void (async () => {
      const [diff, files] = await Promise.all([
        api.getRunDiff(runId).catch(() => null),
        api.getRunFiles(runId).catch(() => null),
      ]);
      if (active) setChanges({ diff, files, loading: false });
    })();
    return () => {
      active = false;
    };
  }, [runId, snapshotKey, isSampleMode]);

  return runId ? changes : { ...changes, loading: false };
}
