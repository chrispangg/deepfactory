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
  runsOf,
  type StepCache,
  withLiveEvents,
} from "../utils/chat-source";
import {
  getStreamPath,
  readStreamMessage,
  RELOAD_DELAY_MS,
  STREAM_TYPES,
  type StreamMessage,
} from "../utils/live-chat";
import { loadSampleChat } from "../utils/sample-chat";

const RETRY_DELAY_MS = 3_000;

export interface Changes {
  diff: RunDiffResponse | null;
  files: RunFilesResponse | null;
  loading: boolean;
  error?: string;
}

export function useChat(
  id: string,
  isSampleMode: boolean,
  graph: BlueprintGraphPayload | undefined,
  sessionId?: string,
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
            const next = await loadChat(api, id, cacheRef.current);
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
  const streamUrl = source && getStreamPath(source);

  useEffect(() => {
    if (isSampleMode || !streamUrl) return;
    const stream = new EventSource(streamUrl);
    let timer: number | undefined;
    const reloadSoon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reload(), RELOAD_DELAY_MS);
    };
    // Finds out whether the server is still there. If it isn't, the failed load says so.
    stream.addEventListener("error", reloadSoon);
    for (const type of STREAM_TYPES) {
      stream.addEventListener(type, (raw) => {
        if (!sourceRef.current) return;
        const message = JSON.parse((raw as MessageEvent<string>).data) as StreamMessage;
        const change = readStreamMessage(sourceRef.current, type, message);
        if (change?.kind === "add") {
          const { record } = change;
          setLive((current) =>
            current.some((known) => eventKey(known) === eventKey(record)) ? current : [...current, record],
          );
        } else if (change) {
          // A finished step is only loaded again when its sub-agents change.
          if (change.hasNewSubAgents) cacheRef.current.clear();
          reloadSoon();
        }
      });
    }
    return () => {
      window.clearTimeout(timer);
      stream.close();
    };
  }, [isSampleMode, streamUrl, reload]);

  const current = useMemo(() => (source ? withLiveEvents(source, live) : null), [source, live]);
  const chat = useMemo(
    () => (current ? buildChat(current, graph, sessionId) : null),
    [current, graph, sessionId],
  );

  return { source: current, chat, error, reload };
}

/** Loads a run's diff and files, and loads them again when the agent saves a new snapshot. */
export function useChanges(run: RunRecord | undefined, isSampleMode: boolean): Changes {
  const [changes, setChanges] = useState<Changes & { runId: string }>();
  const runId = run?.id;
  const snapshotKey = run?.workspaceSnapshotKey;

  useEffect(() => {
    if (!runId) return;
    if (isSampleMode) {
      setChanges({
        runId,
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
      if (active)
        setChanges({
          runId,
          diff,
          files,
          loading: false,
          error: !diff ? "Couldn’t load this run’s diff. Try reloading the page." : undefined,
        });
    })();
    return () => {
      active = false;
    };
  }, [runId, snapshotKey, isSampleMode]);

  // A session switch must never show the preceding worker's diff while this one loads.
  return changes && changes.runId === runId ? changes : { diff: null, files: null, loading: !!runId };
}
