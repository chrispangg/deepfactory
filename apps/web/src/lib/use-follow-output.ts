import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const NEAR_BOTTOM_PX = 48;

/** Keeps the newest output in view, unless the reader has scrolled up to something older. */
export function useFollowOutput(scrollRef: RefObject<HTMLElement | null>, ...output: unknown[]) {
  return useSessionFollowOutput(scrollRef, "", true, ...output);
}

/** Remember a reader's place independently in each conversation, including across lazy loads. */
export function useSessionFollowOutput(
  scrollRef: RefObject<HTMLElement | null>,
  sessionKey: string,
  ready: boolean,
  ...output: unknown[]
) {
  const positions = useRef(new Map<string, number>());
  const displayed = useRef<string | undefined>(undefined);
  const following = useRef(true);
  const lastTop = useRef(0);
  const [isBehind, setIsBehind] = useState(false);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    following.current = true;
    positions.current.delete(sessionKey);
    setIsBehind(false);
  }, [scrollRef, sessionKey]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    // Behind a panel it has no height, which would read as being at the bottom.
    if (!el?.clientHeight || !ready || displayed.current !== sessionKey) return;
    lastTop.current = el.scrollTop;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (following.current) positions.current.delete(sessionKey);
    else positions.current.set(sessionKey, el.scrollTop);
    setIsBehind(!following.current);
  }, [scrollRef, ready, sessionKey]);

  /** Updates `following` right away, as the scroll event comes after the resize that jumps down. */
  const scrollToElement = useCallback(
    (element: HTMLElement) => {
      element.scrollIntoView();
      onScroll();
    },
    [onScroll],
  );

  const followOutput = useCallback(() => {
    const el = scrollRef.current;
    if (!ready || !el?.clientHeight) return;
    if (displayed.current !== sessionKey) {
      displayed.current = sessionKey;
      const saved = positions.current.get(sessionKey);
      if (saved === undefined) jumpToLatest();
      else {
        el.scrollTop = saved;
        onScroll();
      }
      return;
    }
    // The scroll event comes a frame after the reader scrolls up, and new output can come first.
    if (el && lastTop.current - el.scrollTop >= NEAR_BOTTOM_PX) onScroll();
    if (following.current) jumpToLatest();
  }, [scrollRef, jumpToLatest, onScroll, sessionKey, ready]);

  useLayoutEffect(() => {
    if (!ready) {
      displayed.current = undefined;
      setIsBehind(false);
      return;
    }
    followOutput();
    if (!following.current) onScroll();
  }, [...output, followOutput, onScroll, ready]);

  // The message box grows as you type, which shortens the space above it.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(followOutput);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, followOutput]);

  return { isBehind, jumpToLatest, scrollToElement, onScroll };
}
