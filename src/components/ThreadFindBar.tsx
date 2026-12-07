//! `Ctrl+F` find-in-thread floating bar (`UI-PR 4`, `ia-component-audit.md` §13).
//!
//! Opens at `0ms` (keyboard-initiated `100+/day` action — zero animation per
//! `emil-design-eng`), highlights matches via CSS Custom Highlight API
//! (`CSS.highlights`, zero DOM mutation of React Markdown nodes), displays a
//! live `current/total` counter, and supports Enter / Shift+Enter / Escape.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

import { useStrings } from "../lib/useLocale";
import { useReducedMotion } from "../lib/useReducedMotion";
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, SearchIcon } from "./icons";

const HIGHLIGHT_ALL = "nex-thread-find";
const HIGHLIGHT_ACTIVE = "nex-thread-find-active";
let activeHighlightOwner: symbol | null = null;

interface HighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => boolean;
}

function getCssHighlights(): HighlightRegistryLike | null {
  if (typeof CSS === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike })
    .highlights;
  return registry ?? null;
}

function createHighlight(ranges: Range[]): unknown | null {
  const Ctor = (
    globalThis as unknown as {
      Highlight?: new (...ranges: Range[]) => unknown;
    }
  ).Highlight;
  if (typeof Ctor !== "function") return null;
  try {
    return new Ctor(...ranges);
  } catch {
    return null;
  }
}

function clearThreadHighlights(): void {
  const registry = getCssHighlights();
  if (!registry) return;
  registry.delete(HIGHLIGHT_ALL);
  registry.delete(HIGHLIGHT_ACTIVE);
}

function collectMatches(root: HTMLElement, query: string): Range[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("[hidden], .nex-message-actions, .nex-sr-only")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? "";
    const lower = text.toLowerCase();
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      const range = document.createRange();
      range.setStart(current, at);
      range.setEnd(current, at + needle.length);
      ranges.push(range);
      from = at + needle.length;
    }
    current = walker.nextNode();
  }
  return ranges;
}

export interface ThreadFindBarProps {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  contentVersion: string;
}

export default function ThreadFindBar({
  open,
  containerRef,
  onClose,
  contentVersion,
}: ThreadFindBarProps) {
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const ownerIdRef = useRef<symbol | null>(null);
  if (ownerIdRef.current === null) {
    ownerIdRef.current = Symbol("nex-thread-find");
  }
  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeIdx, setActiveIdx] = useState(-1);

  useLayoutEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [open]);

  const paintHighlights = useCallback(
    (ranges: Range[], index: number, shouldScroll: boolean) => {
      const registry = getCssHighlights();
      if (registry) {
        if (ranges.length === 0) {
          if (activeHighlightOwner === ownerIdRef.current) {
            clearThreadHighlights();
            activeHighlightOwner = null;
          }
        } else {
          const all = createHighlight(ranges);
          if (all) registry.set(HIGHLIGHT_ALL, all);
          const activeRange = index >= 0 ? ranges[index] : undefined;
          if (activeRange) {
            const active = createHighlight([activeRange]);
            if (active) registry.set(HIGHLIGHT_ACTIVE, active);
          } else {
            registry.delete(HIGHLIGHT_ACTIVE);
          }
          activeHighlightOwner = ownerIdRef.current;
        }
      }
      if (shouldScroll && index >= 0 && ranges[index]) {
        const host = ranges[index].startContainer.parentElement;
        if (host && typeof host.scrollIntoView === "function") {
          host.scrollIntoView({
            behavior: reducedMotion ? "auto" : "smooth",
            block: "center",
          });
        }
      }
    },
    [reducedMotion]
  );

  useEffect(() => {
    if (!open) {
      rangesRef.current = [];
      setMatchCount(0);
      setActiveIdx(-1);
      if (activeHighlightOwner === ownerIdRef.current) {
        clearThreadHighlights();
        activeHighlightOwner = null;
      }
      return;
    }
    const root = containerRef.current;
    if (!root || !query.trim()) {
      rangesRef.current = [];
      setMatchCount(0);
      setActiveIdx(-1);
      if (activeHighlightOwner === ownerIdRef.current) {
        clearThreadHighlights();
        activeHighlightOwner = null;
      }
      return;
    }
    const ranges = collectMatches(root, query);
    rangesRef.current = ranges;
    setMatchCount(ranges.length);
    const nextIdx = ranges.length > 0 ? 0 : -1;
    setActiveIdx(nextIdx);
    paintHighlights(ranges, nextIdx, ranges.length > 0);
  }, [open, query, contentVersion, containerRef, paintHighlights]);

  useEffect(() => {
    const ownerId = ownerIdRef.current;
    return () => {
      if (activeHighlightOwner === ownerId) {
        clearThreadHighlights();
        activeHighlightOwner = null;
      }
    };
  }, []);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const next =
        activeIdx < 0
          ? 0
          : (activeIdx + delta + ranges.length) % ranges.length;
      setActiveIdx(next);
      paintHighlights(ranges, next, true);
    },
    [activeIdx, paintHighlights]
  );

  if (!open) return null;

  const counterText =
    query.trim().length > 0
      ? t("conv.findCounter", {
          current: matchCount > 0 ? activeIdx + 1 : 0,
          total: matchCount,
        })
      : "";

  return (
    <div
      className="nex-find-bar"
      role="search"
      aria-label={t("conv.findAria")}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <SearchIcon size={16} className="nex-find-icon" />
      <input
        ref={inputRef}
        type="text"
        role="searchbox"
        className="nex-find-input"
        aria-label={t("conv.findAria")}
        placeholder={t("conv.findPlaceholder")}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            stepMatch(event.shiftKey ? -1 : 1);
          }
        }}
      />
      {counterText && (
        <span className="nex-find-count" role="status" aria-live="polite">
          {counterText}
        </span>
      )}
      <button
        type="button"
        className="nex-find-btn"
        aria-label={t("conv.findPrev")}
        disabled={matchCount === 0}
        onClick={() => stepMatch(-1)}
      >
        <ChevronUpIcon size={16} />
      </button>
      <button
        type="button"
        className="nex-find-btn"
        aria-label={t("conv.findNext")}
        disabled={matchCount === 0}
        onClick={() => stepMatch(1)}
      >
        <ChevronDownIcon size={16} />
      </button>
      <button
        type="button"
        className="nex-find-btn"
        aria-label={t("conv.findClose")}
        onClick={onClose}
      >
        <CloseIcon size={16} />
      </button>
    </div>
  );
}
