//! Composer popover geometry — pure arithmetic, tested with the captured
//! window's numbers. jsdom cannot measure layout, so the hook is not tested
//! here; these are the two decisions it makes.

import { describe, expect, it } from "vitest";

import {
  COMPOSER_POPOVER_GAP,
  composerPopoverPlacement,
  popoverMaxHeightFromCard,
  popoverOffsetFromCard,
} from "./composerPopover";

describe("composer popover — offset from the card", () => {
  it("puts the popover's bottom 8px above the card, not above the trigger", () => {
    // Real capture: card top 379, model/context trigger row around 447.
    const offset = popoverOffsetFromCard(447, 379);
    expect(offset).toBe(76);
    // The popover's bottom is `triggerTop - sideOffset`.
    expect(447 - offset).toBe(379 - COMPOSER_POPOVER_GAP);
  });

  it("follows the trigger when attachments or wrapping move it down", () => {
    // A taller trigger row is still inside the same card.
    expect(popoverOffsetFromCard(500, 379)).toBe(129);
    expect(500 - popoverOffsetFromCard(500, 379)).toBe(371);
    // A card that starts higher moves the offset with it.
    expect(popoverOffsetFromCard(420, 300)).toBe(128);
    expect(420 - popoverOffsetFromCard(420, 300)).toBe(292);
  });

  it("never asks for less than the gap when the trigger is above the card", () => {
    expect(popoverOffsetFromCard(100, 379)).toBe(COMPOSER_POPOVER_GAP);
  });

  it("falls back to the gap when a rectangle is unmeasurable", () => {
    expect(popoverOffsetFromCard(Number.NaN, 379)).toBe(COMPOSER_POPOVER_GAP);
    expect(popoverOffsetFromCard(447, Number.POSITIVE_INFINITY)).toBe(
      COMPOSER_POPOVER_GAP
    );
  });
});

describe("composer popover — height cap", () => {
  it("caps the body to the space between the app header and the card", () => {
    // 1200×800 capture: card top 379, tab strip bottom 56.
    // 379 - 56 - 8 (card gap) - 8 (header padding) = 307.
    expect(popoverMaxHeightFromCard(379, 56)).toBe(307);
    expect(popoverMaxHeightFromCard(800, 56)).toBe(728);
  });

  it("never returns a negative height", () => {
    expect(popoverMaxHeightFromCard(4, 0)).toBe(0);
    expect(popoverMaxHeightFromCard(Number.NaN, 56)).toBe(0);
    expect(popoverMaxHeightFromCard(379, Number.NaN)).toBe(0);
  });
});

describe("composer popover — placement flip", () => {
  it("opens above the card when top space is >= 316px", () => {
    const placement = composerPopoverPlacement({
      triggerTop: 447,
      triggerBottom: 475,
      cardTop: 379,
      cardBottom: 491,
      headerBottom: 56,
      viewportHeight: 800,
    });
    expect(placement).toEqual({
      side: "top",
      sideOffset: 76,
      maxHeight: 307,
    });
  });

  it("flips below the card when top space is < 316px and more space is available below (960x720 centered)", () => {
    const placement = composerPopoverPlacement({
      triggerTop: 360,
      triggerBottom: 386,
      cardTop: 308,
      cardBottom: 394,
      headerBottom: 40,
      viewportHeight: 720,
    });
    expect(placement).toEqual({
      side: "bottom",
      sideOffset: 16,
      maxHeight: 310,
    });
  });

  it("stays above the card when top space is < 316px but bottom space is even smaller", () => {
    const placement = composerPopoverPlacement({
      triggerTop: 312,
      triggerBottom: 338,
      cardTop: 260,
      cardBottom: 346,
      headerBottom: 40,
      viewportHeight: 450,
    });
    expect(placement).toEqual({
      side: "top",
      sideOffset: 60,
      maxHeight: 204,
    });
  });

  it("flips below the card when top space is < 180px (empty-state composer near header)", () => {
    // Captured empty-state geometry: cardTop=77, headerBottom=40 -> 37px top space.
    const placement = composerPopoverPlacement({
      triggerTop: 144,
      triggerBottom: 172,
      cardTop: 77,
      cardBottom: 184,
      headerBottom: 40,
      viewportHeight: 900,
    });
    expect(placement).toEqual({
      side: "bottom",
      sideOffset: 20, // cardBottom(184) - triggerBottom(172) + gap(8)
      maxHeight: 700, // viewportHeight(900) - cardBottom(184) - 16
    });
  });
});
