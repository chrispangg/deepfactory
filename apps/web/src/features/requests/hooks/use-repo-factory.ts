import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import type { RepoFactoryCheck, RunRepoSpec } from "@/types/api";
import type { RepoFactoryState } from "../utils/run-options";

/** Long enough to type a name without checking every letter. */
const TYPING_PAUSE_MS = 400;

/**
 * Looks up the factory in the chosen repo whenever the repo or branch changes. Pass null where repos
 * can't bring their own.
 */
export function useRepoFactory(spec: RunRepoSpec | null): {
  state: RepoFactoryState | undefined;
  chooseServer: () => void;
  checkAgain: () => void;
} {
  const target = spec && {
    codeForge: spec.codeForge,
    owner: spec.owner,
    name: spec.name,
    cloneUrl: spec.cloneUrl,
  };
  const repoKey = target && JSON.stringify(target);
  const branch = spec?.baseBranch ?? "";
  const key = repoKey && JSON.stringify([target, branch]);
  const [found, setFound] = useState<{ key: string; check: RepoFactoryCheck }>();
  const [serverChosenFor, setServerChosenFor] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!key) return;
    const [repo, baseBranch] = JSON.parse(key) as [RunRepoSpec, string];
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      let check: RepoFactoryCheck;
      try {
        check = await api.checkRepoFactory(
          { ...repo, ...(baseBranch ? { baseBranch } : {}) },
          abort.signal,
        );
      } catch (error) {
        const problems = [error instanceof Error ? error.message : String(error)];
        check = { kind: "unreadable", repo: { codeForge: "", owner: "", name: "" }, problems };
      }
      if (!abort.signal.aborted) setFound({ key, check });
    }, TYPING_PAUSE_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [key, attempt]);

  const checkAgain = () => {
    setFound(undefined);
    setAttempt((current) => current + 1);
  };
  if (!key || !repoKey) return { state: undefined, chooseServer: () => {}, checkAgain };
  const check = found?.key === key ? found.check : undefined;
  return {
    state: { isChecking: !check, check, usesServer: serverChosenFor === repoKey },
    chooseServer: () => setServerChosenFor(repoKey),
    checkAgain,
  };
}
