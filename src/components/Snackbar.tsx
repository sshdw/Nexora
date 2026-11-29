//! Snackbar primitive (library) — Stage 13.
//!
//! Transient post-action feedback on the `--popover` surface with at most
//! one action. Announced politely via `role="status"`. Pauses auto-dismiss
//! while hovered, focused, or while the document is hidden (Sonner rule),
//! and enters via an interruptible CSS transition (`200ms --ease-out`).

import { useEffect, useRef, useState } from "react";

const DEFAULT_TIMEOUT_MS = 4000;
const ACTION_TIMEOUT_MS = 8000;

export interface SnackbarProps {
  message: string;
  /** Optional single action (e.g. "Undo"). */
  actionLabel?: string;
  onAction?: () => void;
  onDismiss: () => void;
  /** Overrides the default auto-dismiss delay. */
  timeoutMs?: number;
}

export default function Snackbar({
  message,
  actionLabel,
  onAction,
  onDismiss,
  timeoutMs,
}: SnackbarProps) {
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);

  const initialDelay =
    timeoutMs ?? (actionLabel ? ACTION_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const remainingRef = useRef(initialDelay);
  const startedAtRef = useRef<number | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    remainingRef.current = initialDelay;
  }, [initialDelay]);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) {
        setPaused(true);
      } else {
        setPaused(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  useEffect(() => {
    if (paused) {
      if (startedAtRef.current !== null) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        startedAtRef.current = null;
      }
      return;
    }
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(
      () => dismissRef.current(),
      remainingRef.current
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [paused, initialDelay]);

  return (
    <div
      data-slot="snackbar"
      className="nex-snackbar-toast fixed right-4 bottom-4 z-[var(--nex-sys-z-snackbar)] flex max-w-sm items-center gap-2 rounded-xl border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-[var(--nex-sys-elevation-level1)]"
      role="status"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span>{message}</span>
      {actionLabel !== undefined && (
        <button
          type="button"
          className="shrink-0 rounded-md px-2 py-0.5 font-medium text-primary transition-colors duration-[var(--nex-sys-motion-duration-hover)] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-[var(--nex-sys-motion-scale-press)] motion-reduce:active:scale-none"
          onClick={() => {
            onAction?.();
            dismissRef.current();
          }}
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
