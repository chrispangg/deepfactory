"use client";

import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const KEY_STEP = 16;

/** Vertical drag handle for resizing adjacent workspace panes. */
export function ResizeHandle({
  label,
  edge,
  width,
  minWidth,
  maxWidth,
  onWidthChange,
  className,
}: {
  /** Accessible name, for example "Resize sidebar". */
  label: string;
  /** Which edge of the resized pane the handle sits on. */
  edge: "left" | "right";
  width: number;
  minWidth: number;
  maxWidth: number;
  onWidthChange: (width: number) => void;
  className?: string;
}) {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const growth = edge === "right" ? 1 : -1;
  const clamp = (value: number) => Math.round(Math.min(maxWidth, Math.max(minWidth, value)));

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
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: width };
    setIsDragging(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    onWidthChange(clamp(drag.startWidth + growth * (event.clientX - drag.startX)));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      onWidthChange(clamp(width - growth * KEY_STEP));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      onWidthChange(clamp(width + growth * KEY_STEP));
    } else if (event.key === "Home") {
      event.preventDefault();
      onWidthChange(minWidth);
    } else if (event.key === "End") {
      event.preventDefault();
      onWidthChange(maxWidth);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={minWidth}
      aria-valuemax={Math.max(maxWidth, minWidth)}
      tabIndex={0}
      data-dragging={isDragging ? "true" : undefined}
      title="Drag to resize"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative z-10 hidden w-2 shrink-0 cursor-col-resize touch-none outline-none lg:block",
        className,
      )}
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-signal group-focus-visible:bg-signal group-data-[dragging=true]:bg-signal"
      />
    </div>
  );
}
