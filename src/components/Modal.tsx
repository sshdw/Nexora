//! Dialog primitive (library) — Stage 13.
//!
//! Shared modal chrome for every screen: Esc to close, initial focus,
//! Tab cycling trapped inside the card, focus restoration on close, and
//! background inertness. Uses `--scrim-backdrop` + `backdrop-filter:
//! blur(var(--scrim-blur, 4px))` (0px in High-Contrast and reduced
//! transparency per CFS-5), `--bg-modal` surface, centered
//! `scale(0.96) -> 1` entrance (`200ms --ease-out`) / exit (`140ms
//! --ease-out`), and live `useReducedMotion()` for `exitMs`.

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { useReducedMotion } from "../lib/useReducedMotion";
import { cn } from "../lib/utils";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

const MODAL_EXIT_MS = 140;

/**
 * Mark `element` inert while exempting `[data-nex-window-chrome]` window
 * controls (minimize/maximize/close) so they remain interactive while a modal
 * is open. When an ancestor container wraps the controls (e.g.
 * `.nex-shell-body` or `.nex-window-chrome`), recurse into its children so
 * sibling subtrees (workspace, tabstrip) are inerted without inerting the
 * controls themselves.
 */
function inertSubtreeExemptingChrome(
  element: HTMLElement,
  inerted: HTMLElement[]
) {
  if (element.inert || element.hasAttribute("data-nex-window-chrome")) return;
  if (element.querySelector("[data-nex-window-chrome]")) {
    for (const child of Array.from(element.children)) {
      if (child instanceof HTMLElement) {
        inertSubtreeExemptingChrome(child, inerted);
      }
    }
    return;
  }
  element.inert = true;
  inerted.push(element);
}

export interface ModalShellProps {
  title: string;
  onClose: () => void;
  children: ReactNode | ((requestClose: () => void) => ReactNode);
  /** When true the dialog cannot be dismissed (operation in flight). */
  busy?: boolean;
  /** Top-anchored variant for launchers (command palette): the card docks
   * near the viewport top instead of centering. */
  align?: "center" | "top";
  /** Sheet variant (side panel, no backdrop) for non-destructive dialogs. */
  sheet?: boolean;
  /** Size preset: "settings" renders the centered 880x640 two-pane shell. */
  size?: "default" | "settings";
  /** Omit the default <h3> title header when the child renders its own heading. */
  hideTitle?: boolean;
}

export default function ModalShell({
  title,
  onClose,
  busy = false,
  align = "center",
  children,
  sheet = false,
  size = "default",
  hideTitle = false,
}: ModalShellProps) {
  const reducedMotion = useReducedMotion();
  const exitMs = reducedMotion ? 0 : MODAL_EXIT_MS;

  const cardRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const requestClose = () => {
    if (busy || closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
  };

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => onCloseRef.current(), exitMs);
    return () => window.clearTimeout(timer);
  }, [closing, exitMs]);

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;

    const inerted: HTMLElement[] = [];
    let node: HTMLElement | null = sheet
      ? sheetRef.current
      : backdropRef.current;
    while (node) {
      const parent = node.parentElement;
      if (!parent || parent === document.documentElement) break;
      for (const child of Array.from(parent.children)) {
        if (child !== node && child instanceof HTMLElement) {
          inertSubtreeExemptingChrome(child, inerted);
        }
      }
      node = parent;
    }

    const card = cardRef.current;
    if (card && !card.contains(document.activeElement)) {
      const first = card.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first ?? card).focus();
    }
    return () => {
      for (const element of inerted) element.inert = false;
      const previous = restoreRef.current;
      if (previous && previous.isConnected) previous.focus();
    };
  }, [sheet]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (busy || event.defaultPrevented) return;
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== "Tab") return;
    event.stopPropagation();
    const card = cardRef.current;
    if (!card) return;
    const focusable = Array.from(
      card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
    );
    if (focusable.length === 0) {
      event.preventDefault();
      card.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === card) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !card.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  const state = closing ? "closed" : "open";
  const renderedChildren =
    typeof children === "function" ? children(requestClose) : children;

  return (
    <>
      {!sheet ? (
        <div
          ref={backdropRef}
          data-slot="modal-backdrop"
          data-state={state}
          className={cn(
            "nex-modal-backdrop fixed inset-0 z-[var(--nex-sys-z-dialog)] flex p-4",
            align === "top"
              ? "items-start justify-center pt-[calc(var(--chrome-height)+2rem)]"
              : "items-center justify-center pt-[calc(var(--chrome-height)+1rem)]"
          )}
          role="presentation"
          onClick={busy ? undefined : requestClose}
          onKeyDown={handleKeyDown}
        >
          <div
            ref={cardRef}
            data-slot="modal-card"
            data-size={size}
            data-state={state}
            className={cn(
              "nex-modal-card relative rounded-2xl border border-border bg-bg-modal text-foreground outline-none",
              size === "settings"
                ? "flex flex-col overflow-hidden"
                : "w-full max-w-lg p-5"
            )}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            {!hideTitle && (
              <h3 className="mb-3 text-base font-semibold text-foreground">
                {title}
              </h3>
            )}
            {renderedChildren}
          </div>
        </div>
      ) : (
        <div
          ref={sheetRef}
          data-slot="modal-sheet-backdrop"
          data-state={state}
          className={cn(
            "fixed inset-0 z-[var(--nex-sys-z-dialog)] p-4",
            closing ? "opacity-0" : "opacity-100"
          )}
          role="presentation"
          onKeyDown={handleKeyDown}
        >
          <div
            ref={cardRef}
            data-slot="modal-sheet"
            data-state={state}
            className="nex-modal-sheet fixed bottom-0 right-0 top-[var(--chrome-height)] w-full max-w-[480px] overflow-y-auto border-l border-border bg-bg-modal p-5 text-foreground outline-none"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <h3 className="mb-3 text-base font-semibold text-foreground">
              {title}
            </h3>
            {renderedChildren}
          </div>
        </div>
      )}
    </>
  );
}
