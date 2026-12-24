import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const NEAR_BOTTOM_PX = 48;

/** Keeps the newest output in view, unless the reader has scrolled up to something older. */
export function useFollowOutput(scrollRef: RefObject<HTMLElement | null>, ...output: unknown[]) {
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
    setIsBehind(false);
  }, [scrollRef]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    // Behind a panel it has no height, which would read as being at the bottom.
    if (!el?.clientHeight) return;
    lastTop.current = el.scrollTop;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    setIsBehind(!following.current);
  }, [scrollRef]);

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
    // The scroll event comes a frame after the reader scrolls up, and new output can come first.
    if (el && lastTop.current - el.scrollTop >= NEAR_BOTTOM_PX) onScroll();
    if (following.current) jumpToLatest();
  }, [scrollRef, jumpToLatest, onScroll]);

  useLayoutEffect(() => {
    followOutput();
    if (!following.current) onScroll();
  }, [...output, followOutput, onScroll]);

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
