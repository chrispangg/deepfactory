"use client";

import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { SplitDirection } from "./multiplexer-layout";

const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;
const KEY_STEP = 0.04;

/** Drag or keyboard-resizable divider between two multiplexer panes. */
export function SplitDivider({
  direction,
  ratio,
  onRatioChange,
}: {
  direction: SplitDirection;
  ratio: number;
  onRatioChange: (ratio: number) => void;
}) {
  const dragRef = useRef<{ startPos: number; startRatio: number; size: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const isRow = direction === "row";
  const clamp = (value: number) => Math.round(Math.min(MAX_RATIO, Math.max(MIN_RATIO, value)) * 1000) / 1000;

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setIsDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const parent = event.currentTarget.parentElement;
    if (!parent) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = parent.getBoundingClientRect();
    dragRef.current = {
      startPos: isRow ? event.clientX : event.clientY,
      startRatio: ratio,
      size: isRow ? rect.width : rect.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsDragging(true);
    document.body.style.cursor = isRow ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.size <= 0) return;
    const pos = isRow ? event.clientX : event.clientY;
    onRatioChange(clamp(drag.startRatio + (pos - drag.startPos) / drag.size));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const negativeKey = isRow ? "ArrowLeft" : "ArrowUp";
    const positiveKey = isRow ? "ArrowRight" : "ArrowDown";
    if (event.key === negativeKey) {
      event.preventDefault();
      onRatioChange(clamp(ratio - KEY_STEP));
    } else if (event.key === positiveKey) {
      event.preventDefault();
      onRatioChange(clamp(ratio + KEY_STEP));
    } else if (event.key === "Home") {
      event.preventDefault();
      onRatioChange(MIN_RATIO);
    } else if (event.key === "End") {
      event.preventDefault();
      onRatioChange(MAX_RATIO);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation={isRow ? "vertical" : "horizontal"}
      aria-label={isRow ? "Resize panes horizontally" : "Resize panes vertically"}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={Math.round(MIN_RATIO * 100)}
      aria-valuemax={Math.round(MAX_RATIO * 100)}
      tabIndex={0}
      data-dragging={isDragging ? "true" : undefined}
      title="Drag to resize panes"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative z-20 flex shrink-0 touch-none items-center justify-center bg-transparent outline-none",
        isRow ? "w-2 cursor-col-resize" : "h-2 cursor-row-resize",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "bg-border transition-colors group-hover:bg-signal group-focus-visible:bg-signal group-data-[dragging=true]:bg-signal",
          isRow ? "h-full w-px" : "h-px w-full",
        )}
      />
    </div>
  );
}
