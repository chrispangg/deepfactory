import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo } from "react";
import type { ChatSource } from "../utils/chat-source";
import { buildSessionNavigation, selectedSession } from "../utils/session-navigation";
import { useWorkflowTranscript } from "./use-workflow-transcript";

/** Resolve the URL once so the conversation, review pane and map all follow the same session. */
export function useChatSessions(source: ChatSource | null, isSampleMode: boolean) {
  const query = useSearchParams();
  const router = useRouter();
  const navigation = useMemo(() => (source ? buildSessionNavigation(source) : undefined), [source]);
  const current = navigation && selectedSession(navigation, query);
  const { state, reload } = useWorkflowTranscript({
    childRunId: current?.transcript?.childRunId,
    isSampleMode,
    // A workflow change reloads the root detail. Ordinary chat tokens should not restart a child fetch.
    refreshKey: source?.kind === "run" ? source.loadedAt : undefined,
  });

  useEffect(() => {
    // A planned node may run repeatedly. Pin the link to the visit that actually opened.
    if (query.has("node") && current?.transcript?.kind === "step") {
      router.replace(current.href, { scroll: false });
    }
  }, [query, current, router]);

  return { navigation, current, transcript: state, reload };
}
