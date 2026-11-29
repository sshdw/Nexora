//! Tooltip primitive (library) — Stage 13.
//!
//! Short clarification bubble on the `--popover` surface with warm-hover
//! delay skipping (300ms initial hover delay; 0ms instant switch when
//! scanning adjacent toolbar controls within 500ms) and keyboard focus
//! parity. The bubble is `aria-hidden` because the trigger's `aria-label`
//! always carries the accessible name.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

import { cn } from "../lib/utils";

const INITIAL_DELAY_MS = 300;
const WARM_WINDOW_MS = 500;

let lastTooltipActiveAt = 0;

function isTooltipWarm(): boolean {
  return Date.now() - lastTooltipActiveAt < WARM_WINDOW_MS;
}

export interface TooltipProps {
  /** One-line clarification, mirrored by the trigger's accessible name. */
  label: string;
  children: ReactElement;
  /** Render the bubble in a body portal (for scroll containers). */
  portal?: boolean;
  /** Side relative to the trigger (defaults to "bottom"). */
  side?: "top" | "bottom" | "right";
  /** Horizontal alignment in inline mode (defaults to "center"). */
  align?: "center" | "start" | "end";
}

interface BubblePosition {
  top: number;
  left: number;
}

export default function Tooltip({
  label,
  children,
  portal = false,
  side = "bottom",
  align = "center",
}: TooltipProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const delayRef = useRef<number | null>(null);
  const [position, setPosition] = useState<BubblePosition | null>(null);
  const [instant, setInstant] = useState(false);

  const clearPendingDelay = () => {
    if (delayRef.current !== null) {
      window.clearTimeout(delayRef.current);
      delayRef.current = null;
    }
  };

  useEffect(() => clearPendingDelay, []);

  const openNow = (immediate: boolean) => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const rect = anchor.getBoundingClientRect();
    setInstant(immediate);
    if (side === "right") {
      setPosition({
        top: rect.top + rect.height / 2,
        left: rect.right + 8,
      });
    } else {
      setPosition({
        top: side === "top" ? rect.top - 8 : rect.bottom + 6,
        left: rect.right,
      });
    }
    lastTooltipActiveAt = Date.now();
  };

  const handleMouseEnter = () => {
    clearPendingDelay();
    if (isTooltipWarm()) {
      openNow(true);
      return;
    }
    delayRef.current = window.setTimeout(() => {
      delayRef.current = null;
      openNow(false);
    }, INITIAL_DELAY_MS);
  };

  const handleFocus = () => {
    clearPendingDelay();
    openNow(true);
  };

  const hide = () => {
    clearPendingDelay();
    if (position !== null) {
      lastTooltipActiveAt = Date.now();
    }
    setPosition(null);
  };

  if (!portal) {
    const sideClass =
      side === "right"
        ? "left-full top-1/2 -translate-y-1/2 ml-2 origin-left"
        : side === "top"
          ? "bottom-full mb-2 origin-bottom"
          : "top-full mt-1.5 origin-top";
    const alignClass =
      side === "right"
        ? ""
        : align === "start"
          ? "left-0"
          : align === "end"
            ? "right-0"
            : "left-1/2 -translate-x-1/2";
    return (
      <span className="nex-tooltip-wrap group/tooltip relative inline-flex">
        {children}
        <span
          data-slot="tooltip-bubble"
          data-side={side}
          className={cn(
            "nex-tooltip-inline-bubble pointer-events-none absolute z-[var(--nex-sys-z-tooltip)]",
            sideClass,
            alignClass,
            "rounded-md border border-border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-[var(--nex-sys-elevation-level1)]"
          )}
          aria-hidden="true"
        >
          {label}
        </span>
      </span>
    );
  }

  return (
    <span
      ref={anchorRef}
      className="group/tooltip relative inline-flex"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={hide}
      onFocus={handleFocus}
      onBlur={hide}
    >
      {children}
      {createPortal(
        <span
          data-slot="tooltip-bubble"
          data-side={side}
          data-instant={instant ? "true" : undefined}
          data-state={position === null ? "closed" : "open"}
          className={cn(
            "nex-tooltip-portal-bubble pointer-events-none fixed z-[var(--nex-sys-z-tooltip)]",
            side === "right"
              ? "-translate-y-1/2 origin-left"
              : side === "top"
                ? "-translate-x-full -translate-y-full origin-bottom"
                : "-translate-x-full origin-top",
            "rounded-md border border-border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-[var(--nex-sys-elevation-level1)]",
            position === null ? "hidden" : "block"
          )}
          style={
            position === null
              ? undefined
              : { top: position.top, left: position.left }
          }
          aria-hidden="true"
        >
          {label}
        </span>,
        document.body
      )}
    </span>
  );
}
