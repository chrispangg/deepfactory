import {
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export const SWIPE_THRESHOLD = 64;
const AXIS_LOCK_PX = 8;

export type SwipeDirection = "left" | "right";

interface SwipeState {
  pointerId: number;
  startX: number;
  startY: number;
  axis: "x" | "y" | null;
  offset: number;
  moved: boolean;
}

/**
 * Horizontal pointer swipe that leaves vertical scrolling and normal clicks alone. Once the
 * gesture clearly moves sideways it captures the pointer, translates the row, and calls the
 * matching direction handler (or `onAction` for either direction) if released past the threshold.
 * Any click that follows a drag is suppressed.
 */
export function useSwipeAction({
  disabled = false,
  onAction,
  onSwipeLeft,
  onSwipeRight,
  threshold = SWIPE_THRESHOLD,
}: {
  disabled?: boolean;
  /** Called for either direction, for rows where both directions do the same thing. */
  onAction?: () => void;
  /** Swipe toward the left edge (negative offset). */
  onSwipeLeft?: () => void;
  /** Swipe toward the right edge (positive offset). */
  onSwipeRight?: () => void;
  threshold?: number;
}) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<SwipeState | null>(null);
  const suppressClickRef = useRef(false);
  const clearSuppressRef = useRef<number | null>(null);

  const hasAction = useCallback(
    (direction: SwipeDirection) =>
      direction === "left" ? Boolean(onSwipeLeft ?? onAction) : Boolean(onSwipeRight ?? onAction),
    [onAction, onSwipeLeft, onSwipeRight],
  );

  useEffect(
    () => () => {
      if (clearSuppressRef.current !== null) window.clearTimeout(clearSuppressRef.current);
    },
    [],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (disabled) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      // Buttons and form controls keep their own gestures. Links are allowed: a horizontal drag
      // suppresses their click and a normal tap still navigates.
      if (target?.closest("button, input, textarea, select, [data-no-swipe]")) return;
      suppressClickRef.current = false;
      if (clearSuppressRef.current !== null) {
        window.clearTimeout(clearSuppressRef.current);
        clearSuppressRef.current = null;
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        axis: null,
        offset: 0,
        moved: false,
      };
    },
    [disabled],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (drag.axis === null) {
        if (Math.abs(dx) < AXIS_LOCK_PX && Math.abs(dy) < AXIS_LOCK_PX) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          drag.axis = "y";
          return;
        }
        if (!hasAction(dx < 0 ? "left" : "right")) {
          drag.axis = "y";
          return;
        }
        drag.axis = "x";
        drag.moved = true;
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic pointers and older browsers may not support capture; the drag still works.
        }
        setDragging(true);
      }
      if (drag.axis !== "x") return;
      event.preventDefault();
      drag.offset = dx;
      drag.moved = drag.moved || Math.abs(dx) > AXIS_LOCK_PX;
      setOffset(dx);
    },
    [hasAction],
  );

  const finish = useCallback(
    (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Nothing to release.
      }
      const swiped = drag.axis === "x" && Math.abs(drag.offset) >= threshold;
      const moved = drag.axis === "x" && drag.moved;
      const direction: SwipeDirection = drag.offset < 0 ? "left" : "right";
      dragRef.current = null;
      setOffset(0);
      setDragging(false);
      if (moved) {
        suppressClickRef.current = true;
        clearSuppressRef.current = window.setTimeout(() => {
          suppressClickRef.current = false;
          clearSuppressRef.current = null;
        }, 350);
      }
      if (!cancelled && swiped) {
        if (direction === "left") (onSwipeLeft ?? onAction)?.();
        else (onSwipeRight ?? onAction)?.();
      }
    },
    [onAction, onSwipeLeft, onSwipeRight, threshold],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => finish(event, false),
    [finish],
  );
  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => finish(event, true),
    [finish],
  );

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClickRef.current = false;
  }, []);

  const onDragStart = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      if (!disabled) event.preventDefault();
    },
    [disabled],
  );

  return {
    offset,
    dragging,
    ready: Math.abs(offset) >= threshold,
    direction: offset < 0 ? ("left" as const) : offset > 0 ? ("right" as const) : null,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClickCapture,
      onDragStart,
    },
  };
}
