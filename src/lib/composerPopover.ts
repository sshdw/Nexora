//! Composer popover geometry (R6-02 / R6-05 defect fix).
//!
//! The model and context triggers live INSIDE the composer card, in its
//! trailing row. Radix measures `sideOffset` from the trigger's own edge, so
//! `side="top"` + `sideOffset={8}` put the popover's bottom eight pixels
//! above the TRIGGER — which is still inside the card, overlapping it by
//! most of the trigger row. The captured window showed both popovers ending
//! at y≈453 while the card starts at y=379.
//!
//! The fix is arithmetic, not a hardcoded 80 px: measure the trigger's top
//! and the card's top on open, then add the distance between them to the
//! gap. The popover's bottom is `triggerTop - sideOffset`, so this helper
//! makes that equal to `cardTop - gap`:
//!
//!   sideOffset = (triggerTop - cardTop) + gap
//!   triggerTop - sideOffset = cardTop - gap
//!
//! Attachments and wrapped rows move `triggerTop`, so the offset follows
//! them. The same measurement caps the popover's height to the space
//! between the app header and the card (`cardTop - headerBottom - 16`),
//! which is what keeps the context body from covering the header or the
//! budget card; the body itself scrolls.
//!
//! jsdom measures no layout, so the pure functions below are unit-tested
//! with the real captured numbers; the hook only supplies the rectangles.

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** The visible gap between the popover and the card's border. */
export const COMPOSER_POPOVER_GAP = 8;
/** Keep the popover's outer edge this far from the viewport's edge. */
export const COMPOSER_POPOVER_VIEWPORT_PADDING = 8;
/** Minimum top space (`cardTop - headerBottom`) required to open above the card. */
export const COMPOSER_POPOVER_MIN_TOP_SPACE = 316;

export type ComposerPopoverSide = "top" | "bottom";

export interface ComposerPopoverPlacement {
  side: ComposerPopoverSide;
  sideOffset: number;
  maxHeight: number;
}

/**
 * `sideOffset` that puts the popover's bottom `gap` pixels above the card,
 * not above the trigger. Never less than the gap itself.
 */
export function popoverOffsetFromCard(
  triggerTop: number,
  cardTop: number,
  gap: number = COMPOSER_POPOVER_GAP
): number {
  if (!Number.isFinite(triggerTop) || !Number.isFinite(cardTop)) return gap;
  return Math.max(gap, triggerTop - cardTop + gap);
}

/**
 * `sideOffset` when opening below the card (`side="bottom"`): puts the
 * popover's top `gap` pixels below `cardBottom`.
 */
export function popoverBottomOffsetFromCard(
  triggerBottom: number,
  cardBottom: number,
  gap: number = COMPOSER_POPOVER_GAP
): number {
  if (!Number.isFinite(triggerBottom) || !Number.isFinite(cardBottom)) {
    return gap;
  }
  return Math.max(gap, cardBottom - triggerBottom + gap);
}

/**
 * Maximum content height that still leaves `gap` above the card and
 * `padding` below the app header:
 *
 *   cardTop - headerBottom - gap - padding
 *
 * At 1200×800 (card top 379, tab strip bottom 56) that is 307 px.
 */
export function popoverMaxHeightFromCard(
  cardTop: number,
  headerBottom: number,
  gap: number = COMPOSER_POPOVER_GAP,
  padding: number = COMPOSER_POPOVER_VIEWPORT_PADDING
): number {
  if (!Number.isFinite(cardTop) || !Number.isFinite(headerBottom)) return 0;
  return Math.max(0, cardTop - headerBottom - gap - padding);
}

/**
 * Maximum content height when opening below the card (`side="bottom"`):
 *
 *   viewportHeight - cardBottom - gap - padding
 */
export function popoverBottomMaxHeightFromCard(
  cardBottom: number,
  viewportHeight: number,
  gap: number = COMPOSER_POPOVER_GAP,
  padding: number = COMPOSER_POPOVER_VIEWPORT_PADDING
): number {
  if (!Number.isFinite(cardBottom) || !Number.isFinite(viewportHeight)) {
    return 0;
  }
  return Math.max(0, viewportHeight - cardBottom - gap - padding);
}

/**
 * Decide whether the popover opens above or below the composer card.
 * When the card sits near the top of the viewport (`cardTop - headerBottom`
 * < `COMPOSER_POPOVER_MIN_TOP_SPACE`) and more space is available below,
 * flip to `"bottom"` so the popover never collides with the header.
 */
export function composerPopoverPlacement(params: {
  triggerTop: number;
  triggerBottom: number;
  cardTop: number;
  cardBottom: number;
  headerBottom: number;
  viewportHeight: number;
}): ComposerPopoverPlacement {
  const availableTop = params.cardTop - params.headerBottom;
  const availableBottom = params.viewportHeight - params.cardBottom;
  if (
    Number.isFinite(availableTop) &&
    Number.isFinite(availableBottom) &&
    availableTop < COMPOSER_POPOVER_MIN_TOP_SPACE &&
    availableBottom > availableTop
  ) {
    return {
      side: "bottom",
      sideOffset: popoverBottomOffsetFromCard(
        params.triggerBottom,
        params.cardBottom
      ),
      maxHeight: popoverBottomMaxHeightFromCard(
        params.cardBottom,
        params.viewportHeight
      ),
    };
  }
  return {
    side: "top",
    sideOffset: popoverOffsetFromCard(params.triggerTop, params.cardTop),
    maxHeight: popoverMaxHeightFromCard(params.cardTop, params.headerBottom),
  };
}

export interface ComposerPopoverLayout {
  /** Attach to a static, non-scaling `<PopoverAnchor asChild>` wrapper so
   *  trigger `:active scale(0.97)` never shifts the measured rect (#31). */
  anchorRef: RefObject<HTMLSpanElement | null>;
  /** Pass to `PopoverContent.side`. */
  side: ComposerPopoverSide;
  /** Pass to `PopoverContent.sideOffset`. */
  sideOffset: number;
  /** Pass to `PopoverContent.style.maxHeight` once measured. */
  maxHeight: number | undefined;
  /** Call when the popover opens, before its content mounts. */
  measure: () => void;
}

/**
 * Measure the static anchor wrapper against the composer card on open. The
 * card is the nearest `.nex-composer-shell`; popovers in this row share it.
 */
export function useComposerPopoverLayout(
  active = false
): ComposerPopoverLayout {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [side, setSide] = useState<ComposerPopoverSide>("top");
  const [sideOffset, setSideOffset] = useState<number>(COMPOSER_POPOVER_GAP);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const card = anchor.closest<HTMLElement>(".nex-composer-shell");
    if (card === null) return;

    const triggerRect = anchor.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    // jsdom returns a zero rect for every element; do not turn that into a
    // zero-height popover. In the app the card always has a real box.
    if (cardRect.width === 0 && cardRect.height === 0) return;

    const header = document.querySelector<HTMLElement>(".nex-tabstrip");
    const headerBottom = header?.getBoundingClientRect().bottom ?? 0;

    const placement = composerPopoverPlacement({
      triggerTop: triggerRect.top,
      triggerBottom: triggerRect.bottom,
      cardTop: cardRect.top,
      cardBottom: cardRect.bottom,
      headerBottom,
      viewportHeight: window.innerHeight,
    });
    setSide(placement.side);
    setSideOffset(placement.sideOffset);
    setMaxHeight(placement.maxHeight);
  }, []);

  useEffect(() => {
    if (!active) return;
    measure();
    window.addEventListener("resize", measure);
    const anchor = anchorRef.current;
    const card = anchor?.closest<HTMLElement>(".nex-composer-shell") ?? null;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && anchor !== null) {
      observer = new ResizeObserver(() => measure());
      observer.observe(anchor);
      if (card !== null && card !== anchor) {
        observer.observe(card);
      }
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [active, measure]);

  return { anchorRef, side, sideOffset, maxHeight, measure };
}
