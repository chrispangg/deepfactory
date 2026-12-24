import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const NEAR_BOTTOM_PX = 48;

/** Keeps the newest output in view, unless the reader has scrolled up to something older. */
export function useFollowOutput(scrollRef: RefObject<HTMLElement | null>, ...output: unknown[]) {
  const following = useRef(true);
  const [isBehind, setIsBehind] = useState(false);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    following.current = true;
    setIsBehind(false);
  }, [scrollRef]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    // Behind a panel it has no height, which would read as being at the bottom.
    if (!el?.clientHeight) return;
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

  useLayoutEffect(() => {
    if (following.current) jumpToLatest();
    else onScroll();
  }, [...output, jumpToLatest, onScroll]);

  // The message box grows as you type, which shortens the space above it.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (following.current) jumpToLatest();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, jumpToLatest]);

  return { isBehind, jumpToLatest, scrollToElement, onScroll };
}
