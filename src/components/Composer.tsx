import type { PromptContextView, PromptSkill } from "../lib/tauri";
import type { ComposerContextState } from "../lib/useComposerContext";
import ComposerPromptSheet from "./ComposerPromptSheet";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type TokenCatalog,
  type TokenIconName,
  type TokenPayload,
} from "./composer/editor";
/* ============================================================
   COMPOSER — the conversation's single dominant control (#220)

   Rebuilt Cursor-style on the mono theme (#220, repainted #235):
   ONE rounded container (`.nex-composer-shell`) holding the field,
   its inline shortcut-teaching line, and a compact bottom control
   row — attach, the two primary modes, the mode/model picker,
   and the one light fill (send). Everything else recedes.

   Anatomy stolen from the owner-supplied reference: the single
   rounded container; a field whose placeholder says where typing
   begins; the read-only workspace line above it (D3); the round "+"
   on the left with the mode/model picker beside it; the context ring
   left of the model (D4); the one arrow/square action on the right
   (D2); hairline separators and no fills where a line will do. See the
   PR body for the two deliberate departures.

   TWO MODES, AND AGENT IS THE ONE THE PANE OPENS ON (R4-02).
   `agentMode` is controlled: the pane owns the value and the
   composer only dispatches `onAgentModeChange`. There is no
   second default here — one owner, one truth.

   MANAGED ATTACHMENTS IN BOTH MODES (Stage 8 / M15). The same draft
   chips and attach action are visible in Chat and Agent. Live Queue and
   Clarify remain text-only, so attachment-bearing live drafts stay visible
   and wait for the current run to finish.

   THE PLACEHOLDER IS THE AFFORDANCE. The textarea keeps its real
   `placeholder` attribute and it is what a user SEES: the field has no
   chrome of its own (the shell is the control), so the placeholder is
   the only thing that says where typing begins. Because it carries that
   whole job it is a sentence that says what to do
   (`conv.messagePlaceholder`), not a bare noun: "Message" read as a form
   label above the caret rather than as an invitation (visual QA, Phase C
   round 4). The accessible name stays the short noun `conv.messageAria`
   — a name names the control; repeating the instruction as the name
   makes AT announce the same sentence twice. The teaching line is a
   quiet row BELOW the editable line, in flow — it used to be an opaque
   `--card` overlay sitting on the placeholder's own line, which left an
   empty composer looking like a stack of chrome with no field at all
   (visual QA, Phase C round 2). Nothing is painted over the
   placeholder.

   THE SHORTCUT CHIPS ARE NOT INVENTED. `palette.toggle` and
   `help.show-shortcuts` are read out of src/lib/shortcuts.ts —
   the same registry the help dialog and the global key effects
   match — so a rebound key changes the chip with it. The "+"
   chip is a capability hint, not a key, and says so by being a
   literal glyph. `src/components/Composer.test.tsx` asserts both ids are
   registered.

   SOURCES OF TRUTH, unchanged from before this PR:
     - agent mode is local composer state (as it always was),
     - autonomy is the lifted `AutonomyStore` (NEX-FE-003),
     - the model is whatever App's provider store says — this
       component only DISPATCHES `onSelectModel`, it never keeps
       a copy, never optimistically rewrites the label, and
       re-renders from the prop when the write lands.
   ============================================================ */

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useComposerPopoverLayout } from "../lib/composerPopover";
import { formatBytes } from "../lib/format";
import {
  openExternalUrl,
  type AccessProfile,
  type Attachment,
  type ConnectionModelCapabilities,
} from "../lib/tauri";
import type { SetAccessProfileOptions } from "../lib/useAccessProfile";
import type { AutonomyStore } from "../lib/useAutonomy";
import { CHATGPT_PLAN_PROVIDER } from "../lib/useProviders";
import type { WorkspaceStore } from "../lib/useWorkspace";
import { useStrings } from "../lib/useLocale";
import AccessProfileControl, { AccessProfileIcon } from "./AccessProfileControl";
import ContextRing from "./ContextRing";
import NexoraButton from "./Button";
import IconButton from "./IconButton";
import ModelPicker, { type ModelConnectionGroup } from "./ModelPicker";
import Tooltip from "./Tooltip";
import WorkspaceContextRow from "./WorkspaceContextRow";
import { Button } from "./ui/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "./ui/popover";
import {
  ArchiveIcon,
  ArrowUpIcon,
  BookIcon,
  BranchIcon,
  ChatGptMarkIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeIcon,
  FileTextIcon,
  FolderIcon,
  PaperclipIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SlidersIcon,
  StopIcon,
  TaskIcon,
  TerminalIcon,
  TrashIcon,
  UndoIcon,
} from "./icons";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings";

export interface ComposerProps {
  /** Current draft (lifted so the Prompt Library can stage text). */
  draft: string;
  onDraftChange: (value: string) => void;
  /** Send the draft. The caller owns readiness and every guard. */
  onSubmit: () => void;
  /** A send is in flight. */
  sending: boolean;
  /** An agent run is starting. */
  agentBusy: boolean;
  /** Attach/remove work is in flight. */
  attachmentsBusy: boolean;
  /** Every send precondition is met (ready + non-empty + idle). */
  canSend: boolean;
  /** Draft attachments (backend order). */
  attachments: readonly Attachment[];
  onPickFiles: () => void;
  /** Local filesystem paths dropped onto the composer shell. */
  onDropPaths?: (paths: string[]) => void;
  /** Dropped or clipboard-pasted browser `File` objects (e.g. `Ctrl+V` screenshot). */
  onPasteFiles?: (files: File[]) => void;
  onRemoveAttachment: (id: number) => void;
  /** Agent mode is on: messages start an agent run. */
  agentMode: boolean;
  onAgentModeChange: (agentMode: boolean) => void;
  /** Agent-only Plan toggle: visible and enabled only when `agentMode` is true. */
  planMode?: boolean;
  onPlanModeChange?: (planMode: boolean) => void;
  /** Lifted autonomy store — owns the shared access profile store. */
  autonomy: AutonomyStore;
  /** Optional profile-change handler (persists + live-switches active runs). */
  onAccessProfileChange?: (
    profile: AccessProfile,
    options?: SetAccessProfileOptions
  ) => Promise<string | null>;
  /** Selected model, or null when none is configured. */
  selectedModel: string | null;
  /** Models offered by the selected provider (empty until a
   *  provider is configured). */
  models: readonly string[];
  /** Persist a model choice. The provider store owns the result. */
  onSelectModel: (model: string) => void;
  /** Optional connection-grouped models across configured connections. */
  connectionGroups?: readonly ModelConnectionGroup[];
  selectedConnectionId?: string | null;
  onSelectConnectionModel?: (connectionId: string, model: string) => void;
  selectedCapabilities?: ConnectionModelCapabilities | null;
  capabilitiesByKey?: ReadonlyMap<string, ConnectionModelCapabilities>;
  selectedEffort?: string | null;
  onSelectEffort?: (effort: string | null) => void;
  /** Last model-selection failure, surfaced in the composer's strip. */
  modelError?: string | null;
  /** Provider + model are configured, so the composer can send. */
  ready: boolean;
  onOpenSettings: () => void;
  /** Conversation the context ring reads (`conversationContextStats`), or null in a draft thread. */
  conversationId: number | null;
  /** Monotonic tick from the pane's run events: the ring refreshes when a
   *  run advances, never on a timer. */
  contextRevision: string;
  /** Active run id, or null when no run is live. Drives the one button's
   *  arrow → square swap (D2). */
  liveRunId: number | null;
  /** Stop the live run. The same button becomes Square while it is set. */
  onStop: () => void;
  /** Send a live `Clarify now` steering message while a run is active. */
  onClarifyNow?: () => void;
  /** Enqueue the draft onto the persistent FIFO queue while a run is active. */
  onQueuePrompt?: () => void;
  /** True while a live clarification or queue enqueue call is in flight. */
  liveActionBusy?: boolean;
  /** Workspace store for the control row above the card (D3 / R6-03). */
  workspace: WorkspaceStore;
  /** Focus the field when an empty conversation opens (D1). The effect
   *  never steals focus from a modal or from another field. */
  autoFocusField?: boolean;
  /** Trigger manual `/compact` context compaction (`M16`). */
  onCompactContext?: () => void;
  /** True while manual `/compact` is in flight. */
  compactBusy?: boolean;
  /** Toggle/open Right Overview Panel directly on the Context tab. */
  onToggleContext?: () => void;
  /** Whether the Right Overview Panel is currently open on the Context tab. */
  contextOpen?: boolean;
  promptContext?: ComposerContextState;
  onReview?: (view: PromptContextView) => Promise<boolean>;
  onUndo?: () => void;
  /** Whether this composer belongs to the primary active pane (defaults to true). */
  isActive?: boolean;
}

const CONTEXT_SELECTORS = ["file", "folder", "diff", "symbol"] as const;

function slashItemIcon(id: string) {
  switch (id) {
    case "agent":
      return <TerminalIcon size={16} />;
    case "chat":
      return <BookIcon size={16} />;
    case "plan":
      return <TaskIcon size={16} />;
    case "compact":
      return <ArchiveIcon size={16} />;
    case "attach":
      return <PaperclipIcon size={16} />;
    case "clear":
      return <TrashIcon size={16} />;
    case "settings":
      return <SettingsIcon size={16} />;
    case "review":
      return <SearchIcon size={16} />;
    case "undo":
      return <UndoIcon size={16} />;
    case "context:file":
      return <FileTextIcon size={16} />;
    case "context:folder":
      return <FolderIcon size={16} />;
    case "context:diff":
      return <BranchIcon size={16} />;
    case "context:symbol":
      return <CodeIcon size={16} />;
    default:
      return <SlidersIcon size={16} />;
  }
}

function slashItemHasChevron(id: string, opensSheet?: boolean): boolean {
  return (
    id === "settings" ||
    id === "review" ||
    id === "attach" ||
    Boolean(opensSheet)
  );
}

function mentionItemIcon(id: string, kind: "workspace" | "attachment" | "action") {
  if (id === "context:file") return <FileTextIcon size={16} />;
  if (id === "context:folder") return <FolderIcon size={16} />;
  if (id === "context:diff") return <BranchIcon size={16} />;
  if (id === "context:symbol") return <CodeIcon size={16} />;
  if (kind === "attachment") return <PaperclipIcon size={16} />;
  return <FolderIcon size={16} />;
}

export function clampCaretPosition(position: number, textLength: number): number {
  if (!Number.isFinite(position) || textLength <= 0) return 0;
  return Math.max(0, Math.min(Math.trunc(position), textLength));
}

function slashAt(draft: string, caret: number) {
  const match = /(?:^|\s)\/([^\s]*)$/.exec(draft.slice(0, caret));
  if (!match) return null;
  return {
    query: match[1].toLowerCase(),
    start: caret - match[1].length - 1,
    end: caret,
  };
}

function mentionAt(draft: string, caret: number) {
  const match = /(?:^|\s)(\/?@)(\S*)$/.exec(draft.slice(0, caret));
  if (!match) return null;
  const tail = /^\S*/.exec(draft.slice(caret))?.[0] ?? "";
  return {
    query: match[2].toLowerCase(),
    slash: match[1] === "/@",
    token: { draft, start: caret - match[1].length - match[2].length, end: caret + tail.length },
  };
}

export default function Composer({
  draft,
  onDraftChange,
  onSubmit,
  sending,
  agentBusy,
  attachmentsBusy,
  canSend,
  attachments,
  onPickFiles,
  onDropPaths,
  onPasteFiles,
  onRemoveAttachment,
  agentMode,
  onAgentModeChange,
  planMode,
  onPlanModeChange,
  autonomy,
  onAccessProfileChange,
  selectedModel,
  models,
  onSelectModel,
  connectionGroups,
  selectedConnectionId = null,
  onSelectConnectionModel,
  selectedCapabilities = null,
  capabilitiesByKey,
  selectedEffort = null,
  onSelectEffort,
  modelError = null,
  ready,
  onOpenSettings,
  conversationId,
  contextRevision,
  liveRunId,
  onStop,
  onClarifyNow,
  onQueuePrompt,
  liveActionBusy = false,
  workspace,
  autoFocusField = false,
  onCompactContext,
  compactBusy = false,
  onToggleContext,
  contextOpen = false,
  promptContext,
  onReview,
  onUndo,
  isActive = true,
}: ComposerProps) {
  const { t } = useStrings();
  const busy = sending || agentBusy;
  const live = liveRunId !== null;
  const editorRef = useRef<ComposerEditorHandle>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const autoFocusedRef = useRef(false);
  const [localPlanMode, setLocalPlanMode] = useState(false);
  const effectivePlan = agentMode && (planMode ?? localPlanMode);

  const [plusOpen, setPlusOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const plusLayout = useComposerPopoverLayout(plusOpen);
  const accessLayout = useComposerPopoverLayout(accessOpen);
  const [slashHighlight, setSlashHighlight] = useState<number | null>(null);
  const slashListId = useId();
  const plusListId = useId();
  const plusListRef = useRef<HTMLDivElement>(null);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);
  const [plusActiveIndex, setPlusActiveIndex] = useState<number | null>(null);
  const [mentionHighlight, setMentionHighlight] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);
  const includedCaret = useRef<number | null>(null);
  const composingRef = useRef(false);
  const handoffTargetRef = useRef<"slash" | "mention" | null>(null);
  const handoffGuardRef = useRef(false);
  const handoffRafRef = useRef<number | null>(null);
  const accessPointerOpenRef = useRef(false);

  const hasLiveDraft = live && draft.trim() !== "";
  const liveTextOnlyBlocked =
    attachments.length > 0 || Boolean(promptContext?.active);
  const canLiveSteer =
    hasLiveDraft && Boolean(onClarifyNow) && !liveTextOnlyBlocked;
  const showStop = live && !canLiveSteer;
  const primaryAction = showStop ? "stop" : canLiveSteer ? "steer" : "send";
  const primaryDisabled = live ? canLiveSteer && liveActionBusy : !canSend;
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const primaryGeneration = useRef(0);
  const pointerPresses = useRef(new Map<number, number>());
  const releasedPointer = useRef<number | null>(null);
  const spacePressed = useRef(false);
  useLayoutEffect(() => {
    // Age held gestures on every committed change, even if the seat later
    // returns to its original operation (e.g. Send → Stop → Send).
    primaryGeneration.current += 1;
    spacePressed.current = false;
  }, [primaryAction, liveRunId, primaryDisabled]);
  const canAttach = !busy && !attachmentsBusy && !live;

  useEffect(() => {
    const finishPointer = (event: PointerEvent) => {
      if (!pointerPresses.current.has(event.pointerId)) return;
      if (
        event.type === "pointerup" &&
        event.target instanceof Node &&
        primaryButtonRef.current?.contains(event.target)
      ) {
        // A legacy MouseEvent click can follow pointerup without carrying
        // its ID. Keep the release for that path. Capture loss is not a
        // cancellation: a click can follow implicit capture release.
        releasedPointer.current = event.pointerId;
      } else {
        pointerPresses.current.delete(event.pointerId);
        if (releasedPointer.current === event.pointerId) {
          releasedPointer.current = null;
        }
      }
    };
    document.addEventListener("pointerup", finishPointer, true);
    document.addEventListener("pointercancel", finishPointer, true);
    return () => {
      document.removeEventListener("pointerup", finishPointer, true);
      document.removeEventListener("pointercancel", finishPointer, true);
    };
  }, []);

  // Cancel any pending handoff animation frame on unmount.
  useEffect(() => {
    return () => {
      if (handoffRafRef.current !== null) {
        cancelAnimationFrame(handoffRafRef.current);
      }
    };
  }, []);

  // Tauri v2 native OS drag-and-drop (provides local filesystem paths directly
  // without needing renderer fs grants). Guarded so browser/jsdom runs skip it.
  useEffect(() => {
    if (!onDropPaths) return;
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((event) => {
          if (cancelled) return;
          const isShellDropTarget = (
            pos: { x: number; y: number } | undefined
          ): boolean => {
            if (!canAttach) return false;
            if (
              document.querySelector('[role="dialog"][aria-modal="true"]') !==
              null
            ) {
              return false;
            }
            const shell = shellRef.current;
            if (!shell) return false;
            if (shell.closest('[aria-hidden="true"], [inert]') !== null) {
              return false;
            }
            const rect = shell.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (!pos) return false;
            const scale = window.devicePixelRatio || 1;
            const x = pos.x / scale;
            const y = pos.y / scale;
            return (
              x >= rect.left &&
              x <= rect.right &&
              y >= rect.top &&
              y <= rect.bottom
            );
          };
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            setDragOver(isShellDropTarget(payload.position));
          } else if (payload.type === "leave") {
            setDragOver(false);
          } else if (payload.type === "drop") {
            setDragOver(false);
            if (
              isShellDropTarget(payload.position) &&
              payload.paths.length > 0
            ) {
              onDropPaths(payload.paths);
            }
          }
        })
      )
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [canAttach, onDropPaths]);

  const handoffFromPlus = useCallback(
    (target: "slash" | "mention") => {
      handoffTargetRef.current = target;
      handoffGuardRef.current = true;
      setPlusOpen(false);
      const fieldEl = editorRef.current?.getElement() ?? null;
      const rawPos =
        fieldEl && document.activeElement === fieldEl
          ? (editorRef.current?.getCaretOffset() ?? draft.length)
          : (caret ?? draft.length);
      const pos = Math.max(0, Math.min(rawPos, draft.length));

      let expectedLength = draft.length;
      let draftChanged = false;
      if (target === "slash") {
        if (!slashAt(draft, pos)) {
          const prefix = pos > 0 && !/\s/.test(draft[pos - 1]) ? " /" : "/";
          const nextDraft = draft.slice(0, pos) + prefix + draft.slice(pos);
          const nextCaret = pos + prefix.length;
          onDraftChange(nextDraft);
          setCaret(nextCaret);
          includedCaret.current = nextCaret;
          expectedLength = nextDraft.length;
          draftChanged = true;
        } else {
          setCaret(pos);
          includedCaret.current = pos;
        }
        setMentionOpen(false);
        setSlashHighlight(null);
        setSlashOpen(true);
      } else {
        if (!mentionAt(draft, pos)) {
          const prefix = pos > 0 && !/\s/.test(draft[pos - 1]) ? " @" : "@";
          const nextDraft = draft.slice(0, pos) + prefix + draft.slice(pos);
          const nextCaret = pos + prefix.length;
          onDraftChange(nextDraft);
          setCaret(nextCaret);
          includedCaret.current = nextCaret;
          expectedLength = nextDraft.length;
          draftChanged = true;
        } else {
          setCaret(pos);
          includedCaret.current = pos;
        }
        setSlashOpen(false);
        setMentionHighlight(0);
        setMentionOpen(true);
      }

      editorRef.current?.focus();
      if (handoffRafRef.current !== null) {
        cancelAnimationFrame(handoffRafRef.current);
      }
      handoffRafRef.current = requestAnimationFrame(() => {
        handoffRafRef.current = null;
        handoffGuardRef.current = false;
        editorRef.current?.focus();
        if (includedCaret.current !== null) {
          if (composingRef.current) {
            includedCaret.current = null;
          } else {
            const liveLength = editorRef.current?.getTextLength() ?? 0;
            if (!draftChanged || liveLength === expectedLength) {
              const clamped = clampCaretPosition(
                includedCaret.current,
                liveLength
              );
              editorRef.current?.setCaretOffset(clamped);
              includedCaret.current = null;
            }
          }
        }
      });
    },
    [caret, draft, onDraftChange]
  );

  const togglePlanMode = useCallback(() => {
    if (!agentMode) return;
    const next = !effectivePlan;
    if (onPlanModeChange) onPlanModeChange(next);
    else setLocalPlanMode(next);
  }, [agentMode, effectivePlan, onPlanModeChange]);

  const setPlanEnabled = useCallback(
    (next: boolean) => {
      if (onPlanModeChange) onPlanModeChange(next);
      else setLocalPlanMode(next);
    },
    [onPlanModeChange]
  );

  // Active caret-local slash/mention query extracted from the current draft.
  const clampedCaret = Math.min(caret ?? draft.length, draft.length);
  const activeSlash = useMemo(
    () => slashAt(draft, clampedCaret),
    [clampedCaret, draft]
  );
  const contextQuery = useMemo(
    () => mentionAt(draft, clampedCaret),
    [clampedCaret, draft]
  );
  const slashCommand = activeSlash?.query;
  const slashContextQuery = contextQuery?.slash ? contextQuery.query : null;
  const slashQuery =
    slashContextQuery === null ? (slashCommand ?? "") : `@${slashContextQuery}`;
  const mentionQuery =
    contextQuery && !contextQuery.slash ? contextQuery.query : "";
  const contextToken = contextQuery?.token;
  const mentionToken = contextQuery?.slash ? undefined : contextToken;

  const slashItems = useMemo(() => {
    const items: Array<{
      id: string;
      command: string;
      description: string;
      disabled: boolean;
      run?: () => void;
      tokenPayload?: TokenPayload;
      skill?: PromptSkill;
      opensSheet?: boolean;
    }> = [
      {
        id: "agent",
        command: "/agent",
        description: t("conv.slashAgentDesc"),
        disabled: agentMode,
        run: () => onAgentModeChange(true),
      },
      {
        id: "chat",
        command: "/chat",
        description: t("conv.slashChatDesc"),
        disabled: !agentMode,
        run: () => onAgentModeChange(false),
      },
      {
        id: "plan",
        command: "/plan",
        description: t("conv.slashPlanDesc"),
        disabled: false,
        run: () => {
          if (!agentMode) {
            onAgentModeChange(true);
            setPlanEnabled(true);
          } else {
            togglePlanMode();
          }
        },
      },
      {
        id: "compact",
        command: "/compact",
        description: t("conv.slashCompactDesc"),
        disabled: compactBusy || !onCompactContext,
        run: () => onCompactContext?.(),
      },
      { id: "attach", command: "/attach", description: t("conv.slashAttachDesc"),
        disabled: busy || attachmentsBusy || live,
        run: () => onPickFiles(),
      },
      {
        id: "clear",
        command: "/clear",
        description: t("conv.slashClearDesc"),
        disabled: draft.length === 0 && !promptContext?.active,
        run: () => {
          promptContext?.clear();
          onDraftChange("");
        },
      },
      {
        id: "settings",
        command: "/settings",
        description: t("conv.slashSettingsDesc"),
        disabled: false,
        run: () => onOpenSettings(),
      },
    ];
    if (promptContext && onReview) {
      items.push({
        id: "review",
        command: "/review",
        description: t("prompt.reviewAction"),
        disabled: !ready || busy || live,
        run: () => promptContext.setSheet({ kind: "review" }),
      });
    }
    if (onUndo) {
      items.push({
        id: "undo",
        command: "/undo",
        description: t("prompt.undoAction"),
        disabled: busy || live,
        run: onUndo,
      });
    }
    if (promptContext) {
      for (const selector of CONTEXT_SELECTORS) {
        items.push({
          id: `context:${selector}`,
          command: `/@${selector}`,
          description: t(`prompt.kind.${selector}`),
          disabled: busy || live,
          tokenPayload: {
            kind: "context",
            id: `context:${selector}`,
            label: `@${selector}`,
            canonical: `@${selector}`,
            icon: selector,
          },
        });
      }
      for (const skill of promptContext.skills) {
        const canInsertDirectly = skill.trusted && skill.enabled;
        items.push({
          id: `skill:${skill.reference.source_id}`,
          command: `/${skill.name}`,
          description: `${skill.description} · ${t(skill.scope === "personal" ? "prompt.personal" : "prompt.project")} / ${skill.path}`,
          disabled: busy || live,
          ...(canInsertDirectly
            ? {
                tokenPayload: {
                  kind: "skill",
                  id: `skill:${skill.reference.source_id}`,
                  label: `/${skill.name}`,
                  canonical: `/${skill.name}`,
                  icon: "skill",
                  description: skill.description,
                },
                skill,
              }
            : {
                opensSheet: true,
                run: () => promptContext.setSheet({ kind: "skill", skill }),
              }),
        });
      }
    }
    if (slashContextQuery !== null) {
      return items.filter((item) => item.id.startsWith("context:") && item.command.startsWith(`/@${slashContextQuery}`));
    }
    if (!slashQuery) return items;
    return items.filter(
      (item) =>
        item.command.slice(1).includes(slashQuery) ||
        item.description.toLowerCase().includes(slashQuery)
    ).sort((a, b) => Number(b.command === `/${slashQuery}`) - Number(a.command === `/${slashQuery}`));
  }, [
    agentMode,
    attachmentsBusy,
    busy,
    live,
    draft,
    onAgentModeChange,
    onCompactContext,
    onDraftChange,
    onOpenSettings,
    onPickFiles,
    onReview,
    onUndo,
    promptContext,
    ready,
    compactBusy,
    setPlanEnabled,
    slashQuery,
    slashContextQuery,
    t,
    togglePlanMode,
  ]);

  const firstEnabledSlashIndex = slashItems.findIndex((item) => !item.disabled);
  const defaultSlashIndex = firstEnabledSlashIndex >= 0 ? firstEnabledSlashIndex : 0;
  const activeSlashIndex = (slashHighlight ?? defaultSlashIndex) % Math.max(1, slashItems.length);
  const stepSlashIndex = useCallback(
    (current: number, delta: 1 | -1): number => {
      const len = slashItems.length;
      if (len === 0) return 0;
      for (let offset = 1; offset <= len; offset += 1) {
        const candidate = (current + delta * offset + len) % len;
        if (!slashItems[candidate]?.disabled) return candidate;
      }
      return (current + delta + len) % len;
    },
    [slashItems]
  );
  const keepSlashOptionVisible = useCallback((option: HTMLButtonElement | null) => {
    const list = option?.closest("ul");
    if (!option || !list) return;
    const row = option.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.top < viewport.top) list.scrollTop += row.top - viewport.top;
    else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
  }, []);

  const mentionItems = useMemo(() => {
    const baseName = (fullPath: string): string => {
      const normalized = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
      const idx = normalized.lastIndexOf("/");
      return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
    };
    const items: Array<{
      id: string;
      label: string;
      detail: string;
      kind: "workspace" | "attachment" | "action";
      token?: string;
      tokenPayload?: TokenPayload;
      run?: () => void;
    }> = [];
    if (promptContext && !live) {
      for (const selector of CONTEXT_SELECTORS) {
        items.push({
          id: `context:${selector}`,
          label: `@${selector}`,
          detail: t(`prompt.kind.${selector}`),
          kind: "workspace",
          tokenPayload: {
            kind: "context",
            id: `context:${selector}`,
            label: `@${selector}`,
            canonical: `@${selector}`,
            icon: selector,
          },
        });
      }
    }
    if (!promptContext && workspace.root) {
      const name = baseName(workspace.root);
      items.push({
        id: `ws:${workspace.root}`,
        label: `@${name}`,
        detail: `${t("conv.mentionWorkspace")} · ${workspace.root}`,
        kind: "workspace",
        token: `@${name}`,
      });
    }
    for (const recent of promptContext ? [] : workspace.recent) {
      if (recent === workspace.root) continue;
      const name = baseName(recent);
      items.push({
        id: `recent:${recent}`,
        label: `@${name}`,
        detail: `${t("conv.mentionRecentFolder")} · ${recent}`,
        kind: "workspace",
        token: `@${name}`,
      });
    }
    for (const att of attachments) {
      items.push({
        id: `att:${att.id}`,
        label: `@${att.file_name}`,
        detail: t("conv.mentionAttachment"),
        kind: "attachment",
        token: `@${att.file_name}`,
      });
    }
    items.push({
      id: "pick-folder",
      label: t("conv.mentionChooseFolder"),
      detail: workspace.root ?? t("workspace.none"),
      kind: "action",
      run: () => {
        void workspace.pickFolder();
      },
    });
    if (!mentionQuery) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(mentionQuery) ||
        item.detail.toLowerCase().includes(mentionQuery)
    );
  }, [attachments, live, mentionQuery, promptContext, t, workspace]);

  const tokenCatalog = useMemo<TokenCatalog>(() => {
    const baseName = (fullPath: string): string => {
      const normalized = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
      const idx = normalized.lastIndexOf("/");
      return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
    };
    const skillNames = new Set<string>();
    for (const skill of promptContext?.skills ?? []) {
      skillNames.add(skill.name.toLowerCase());
    }
    const mentionIcons = new Map<string, TokenIconName>([
      ["@file", "file"],
      ["@folder", "folder"],
      ["@diff", "diff"],
      ["@symbol", "symbol"],
    ]);
    if (workspace.root) {
      mentionIcons.set(`@${baseName(workspace.root).toLowerCase()}`, "workspace");
    }
    for (const recent of workspace.recent) {
      mentionIcons.set(`@${baseName(recent).toLowerCase()}`, "workspace");
    }
    for (const att of attachments) {
      mentionIcons.set(`@${att.file_name.toLowerCase()}`, "attachment");
    }
    return { skillNames, mentionIcons };
  }, [attachments, promptContext?.skills, workspace.recent, workspace.root]);

  const runSlashItem = useCallback(
    (item: (typeof slashItems)[number]) => {
      if (item.disabled) return;
      if (item.tokenPayload) {
        const replaceRange =
          slashContextQuery !== null && contextToken
            ? { start: contextToken.start, end: contextToken.end }
            : activeSlash
              ? { start: activeSlash.start, end: activeSlash.end }
              : undefined;
        const editor = editorRef.current;
        if (editor) {
          editor.insertToken(item.tokenPayload, replaceRange, true);
        } else {
          const replacement = `${item.tokenPayload.canonical} `;
          const next = replaceRange
            ? draft.slice(0, replaceRange.start) +
              replacement +
              draft.slice(replaceRange.end)
            : draft + replacement;
          onDraftChange(next);
        }
        if (item.skill && promptContext) {
          promptContext.includeSkill(item.skill);
        }
        setSlashOpen(false);
        editorRef.current?.focus();
        return;
      }
      if (
        item.id !== "clear" &&
        item.id !== "review" &&
        item.id !== "undo" &&
        !item.id.startsWith("skill:") &&
        !item.id.startsWith("context:") &&
        activeSlash
      ) {
        const before = draft.slice(0, activeSlash.start);
        const after = draft.slice(activeSlash.end);
        const trimmedBefore =
          before.endsWith(" ") && (after.length === 0 || after.startsWith(" "))
            ? before.slice(0, -1)
            : before;
        onDraftChange(trimmedBefore + after);
      }
      item.run?.();
      setSlashOpen(false);
      editorRef.current?.focus();
    },
    [
      activeSlash,
      contextToken,
      draft,
      onDraftChange,
      promptContext,
      slashContextQuery,
    ]
  );

  const runMentionItem = useCallback(
    (item: (typeof mentionItems)[number]) => {
      if (item.run) {
        item.run();
        setMentionOpen(false);
        return;
      }
      const payload: TokenPayload | null = item.tokenPayload
        ? item.tokenPayload
        : item.token
          ? {
              kind: "mention",
              id: item.id,
              label: item.token,
              canonical: item.token,
              icon: item.kind === "attachment" ? "attachment" : "workspace",
            }
          : null;
      if (!payload) return;
      const editor = editorRef.current;
      if (editor) {
        editor.insertToken(
          payload,
          mentionToken
            ? { start: mentionToken.start, end: mentionToken.end }
            : undefined,
          true
        );
      } else {
        const replacement = `${payload.canonical} `;
        let next: string;
        if (mentionToken) {
          next =
            draft.slice(0, mentionToken.start) +
            replacement +
            draft.slice(mentionToken.end);
        } else if (draft.length === 0 || /\s$/.test(draft)) {
          next = draft + replacement;
        } else {
          next = `${draft} ${replacement}`;
        }
        onDraftChange(next);
      }
      setMentionOpen(false);
      editorRef.current?.focus();
    },
    [draft, mentionToken, onDraftChange]
  );

  const handleDraftInput = useCallback(
    (value: string, position: number) => {
      onDraftChange(value);
      setCaret(position);
      const mQuery = mentionAt(value, position);
      const sQuery = slashAt(value, position);
      if (mQuery?.slash || sQuery) {
        if (!slashOpen && promptContext) void promptContext.refresh();
        setPlusOpen(false);
        setSlashOpen(true);
        setSlashHighlight(null);
        setMentionOpen(false);
      } else {
        if (slashOpen) setSlashOpen(false);
        if (mQuery) {
          setPlusOpen(false);
          setMentionOpen(true);
          setMentionHighlight(0);
        } else if (mentionOpen) {
          setMentionOpen(false);
        }
      }
    },
    [mentionOpen, onDraftChange, promptContext, slashOpen]
  );

  const handleSelectionChange = useCallback(
    (position: number, collapsed: boolean, text: string) => {
      setCaret(position);
      if (handoffGuardRef.current) return;
      const mQuery = collapsed ? mentionAt(text, position) : null;
      const sQuery = collapsed ? slashAt(text, position) : null;
      if (mentionOpen && (!mQuery || mQuery.slash)) {
        setMentionOpen(false);
      }
      if (slashOpen && !sQuery && !mQuery?.slash) {
        setSlashOpen(false);
      }
    },
    [mentionOpen, slashOpen]
  );

  const syncEditorTokens = promptContext?.syncEditorTokens;
  const handleTokensChange = useCallback(
    (tokens: TokenPayload[]) => {
      if (!syncEditorTokens) return;
      syncEditorTokens(new Set(tokens.map((token) => token.id)));
    },
    [syncEditorTokens]
  );

  // D1: an empty conversation is the composer, so the caret belongs in the
  // field. The guard is the whole contract: only a body/no-focus state (or
  // this field already) may be claimed, and a modal on top always wins.
  useEffect(() => {
    if (!autoFocusField || autoFocusedRef.current) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null)
      return;
    const fieldEl = editorRef.current?.getElement() ?? null;
    const active = document.activeElement;
    if (
      active !== null &&
      active !== document.body &&
      active !== fieldEl
    )
      return;
    editorRef.current?.focus();
    autoFocusedRef.current = true;
  }, [autoFocusField]);

  const sheet = promptContext?.sheet;
  useEffect(() => {
    if (sheet || includedCaret.current === null || composingRef.current) return;
    const clamped = clampCaretPosition(includedCaret.current, draft.length);
    editorRef.current?.setCaretOffset(clamped);
    includedCaret.current = null;
  }, [draft, sheet]);

  const plusItems = useMemo(() => {
    const items: Array<{
      id: "attach" | "slash" | "mention" | "plan";
      role: "menuitem" | "menuitemcheckbox";
      label: string;
      hint?: string;
      disabled: boolean;
      checked?: boolean;
      separatorBefore?: boolean;
      run: () => void;
    }> = [
      {
        id: "attach",
        role: "menuitem",
        label: t("conv.plusMenuAttach"),
        disabled: busy || attachmentsBusy || live,
        run: () => {
          setPlusOpen(false);
          onPickFiles();
        },
      },
      {
        id: "slash",
        role: "menuitem",
        label: t("conv.plusMenuCommands"),
        disabled: busy,
        run: () => handoffFromPlus("slash"),
      },
      {
        id: "mention",
        role: "menuitem",
        label: t("conv.plusMenuMentions"),
        disabled: busy,
        run: () => handoffFromPlus("mention"),
      },
    ];
    if (agentMode) {
      items.push({
        id: "plan",
        role: "menuitemcheckbox",
        label: t("conv.planToggleAria"),
        hint: t("conv.plusMenuPlanHint"),
        disabled: busy,
        checked: effectivePlan,
        separatorBefore: true,
        run: () => {
          togglePlanMode();
          setPlusOpen(false);
          editorRef.current?.focus();
        },
      });
    }
    return items;
  }, [
    agentMode,
    attachmentsBusy,
    busy,
    effectivePlan,
    handoffFromPlus,
    live,
    onPickFiles,
    t,
    togglePlanMode,
  ]);

  const firstEnabledPlusIndex = plusItems.findIndex((item) => !item.disabled);
  const resolvedPlusIndex =
    plusActiveIndex !== null &&
    plusActiveIndex >= 0 &&
    plusActiveIndex < plusItems.length &&
    !plusItems[plusActiveIndex]?.disabled
      ? plusActiveIndex
      : firstEnabledPlusIndex >= 0
        ? firstEnabledPlusIndex
        : null;
  const activePlusItemId =
    resolvedPlusIndex !== null
      ? `${plusListId}-${plusItems[resolvedPlusIndex]!.id}`
      : undefined;

  const stepPlusIndex = useCallback(
    (current: number | null, delta: 1 | -1): number | null => {
      const len = plusItems.length;
      if (len === 0) return null;
      const start = current ?? (delta === 1 ? -1 : 0);
      for (let offset = 1; offset <= len; offset += 1) {
        const candidate = (start + delta * offset + len) % len;
        if (!plusItems[candidate]?.disabled) return candidate;
      }
      return null;
    },
    [plusItems]
  );

  const runExactSlash = () => {
    if (slashQuery) {
      const matching = slashItems.filter((item) => item.command === `/${slashQuery}`);
      const builtIn = matching.find((item) => !item.id.startsWith("skill:"));
      if (builtIn && !builtIn.disabled) {
        runSlashItem(builtIn);
        return true;
      }
      const matchingSkills = matching.filter((item) => item.id.startsWith("skill:") && !item.disabled);
      if (matchingSkills.length === 1) {
        runSlashItem(matchingSkills[0]);
        return true;
      }
      if (matchingSkills.length > 1) {
        setSlashOpen(true);
        editorRef.current?.focus();
        return true;
      }
      if (slashCommand && promptContext?.skillsLoading) {
        setSlashOpen(true);
        return true;
      }
    }
    return false;
  };

  const submitDraft = () => {
    if (mentionOpen && contextQuery && !contextQuery.slash) {
      const exact = mentionItems.find((item) => item.id.startsWith("context:") && item.label === `@${mentionQuery}`);
      if (exact) {
        runMentionItem(exact);
        return;
      }
    }
    if (!runExactSlash()) onSubmit();
  };
  const fieldFocus = () => editorRef.current?.focus();
  useEffect(() => {
    if (!isActive || conversationId === null || !promptContext) return;
    const onOpenSkills = () => {
      void promptContext.refresh();
      handoffFromPlus("slash");
    };
    window.addEventListener("nexora:open-skills", onOpenSkills);
    return () => window.removeEventListener("nexora:open-skills", onOpenSkills);
  }, [conversationId, handoffFromPlus, isActive, promptContext]);

  return (
    <div className="nex-composer">
      {conversationId !== null && promptContext && sheet && (
        <ComposerPromptSheet
          key={sheet.kind === "skill" ? sheet.skill.reference.revision : sheet.kind}
          conversationId={conversationId}
          state={promptContext}
          sheet={sheet}
          showNoShell={agentMode && promptContext.active}
          onReview={onReview}
          onUseSkill={(skill) => {
            const replaceRange = activeSlash
              ? { start: activeSlash.start, end: activeSlash.end }
              : undefined;
            editorRef.current?.insertToken(
              {
                kind: "skill",
                id: `skill:${skill.reference.source_id}`,
                label: `/${skill.name}`,
                canonical: `/${skill.name}`,
                icon: "skill",
                description: skill.description,
              },
              replaceRange,
              true
            );
            fieldFocus();
          }}
        />
      )}
      <div className="nex-composer-inner">
        <WorkspaceContextRow workspace={workspace} />
        <div
          ref={shellRef}
          className={
            "nex-composer-shell" + (dragOver ? " is-drag-over" : "")
          }
          data-drag-over={dragOver ? "true" : undefined}
          onDragEnter={(event) => {
            if (!canAttach) return;
            const types = Array.from(event.dataTransfer?.types ?? []);
            if (!types.includes("Files")) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDragOver(true);
          }}
          onDragOver={(event) => {
            if (!canAttach) return;
            const types = Array.from(event.dataTransfer?.types ?? []);
            if (!types.includes("Files")) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={() => {
            if (dragDepthRef.current > 0) dragDepthRef.current -= 1;
            if (dragDepthRef.current === 0) setDragOver(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            dragDepthRef.current = 0;
            setDragOver(false);
            if (!canAttach) return;
            const dropped = Array.from(event.dataTransfer?.files ?? []);
            if (dropped.length === 0) return;
            const paths: string[] = [];
            const blobs: File[] = [];
            for (const file of dropped) {
              const nativePath = (file as File & { path?: unknown }).path;
              if (typeof nativePath === "string" && nativePath.trim() !== "") {
                paths.push(nativePath.trim());
              } else {
                blobs.push(file);
              }
            }
            if (paths.length > 0 && onDropPaths) {
              onDropPaths(paths);
            }
            if (blobs.length > 0 && onPasteFiles) {
              onPasteFiles(blobs);
            } else if (paths.length > 0 && !onDropPaths && onPasteFiles) {
              onPasteFiles(dropped);
            }
          }}
        >
          <Popover
            open={slashOpen}
            onOpenChange={(next) => {
              if (!next && handoffGuardRef.current) return;
              setSlashOpen(next);
              if (next) {
                setPlusOpen(false);
                setMentionOpen(false);
                setSlashHighlight(null);
              }
            }}
          >
            <PopoverAnchor className="nex-composer-top-anchor" />
            <PopoverContent
              align="start"
              side="top"
              sideOffset={6}
              instant
              className="nex-composer-trigger-menu"
              onOpenAutoFocus={(event) => event.preventDefault()}
              onFocusOutside={(event) => {
                const fieldEl = editorRef.current?.getElement() ?? null;
                if (
                  handoffGuardRef.current ||
                  event.target === fieldEl ||
                  fieldEl?.contains(event.target as Node)
                ) {
                  event.preventDefault();
                }
              }}
              onInteractOutside={(event) => {
                const fieldEl = editorRef.current?.getElement() ?? null;
                if (
                  handoffGuardRef.current ||
                  event.target === fieldEl ||
                  fieldEl?.contains(event.target as Node)
                ) {
                  event.preventDefault();
                }
              }}
            >
              {slashItems.length === 0 && promptContext?.skillsLoading ? (
                <p role="status" className="nex-composer-trigger-empty">{t("common.loading")}</p>
              ) : slashItems.length === 0 ? (
                <p className="nex-composer-trigger-empty">
                  {t("conv.slashEmpty")}
                </p>
              ) : (
                <ul
                  id={slashListId}
                  role="listbox"
                  aria-label={t("conv.slashMenuAria")}
                  className="nex-composer-trigger-list"
                >
                  {slashItems.map((item, idx) => (
                    <li key={item.id}>
                      <button
                        id={`${slashListId}-${idx}`}
                        ref={idx === activeSlashIndex ? keepSlashOptionVisible : undefined}
                        type="button"
                        role="option"
                        aria-selected={idx === activeSlashIndex}
                        disabled={item.disabled}
                        className={
                          "nex-composer-trigger-option" +
                          (idx === activeSlashIndex ? " is-highlighted" : "")
                        }
                        onClick={() => runSlashItem(item)}
                      >
                        <span className="nex-composer-trigger-icon" aria-hidden="true">
                          {slashItemIcon(item.id)}
                        </span>
                        <code className="nex-composer-trigger-cmd">
                          {item.command}
                        </code>
                        <span
                          className="nex-composer-trigger-desc"
                          title={item.description}
                        >
                          {item.description}
                        </span>
                        {slashItemHasChevron(item.id, item.opensSheet) && (
                          <span className="nex-composer-trigger-chevron" aria-hidden="true">
                            <ChevronRightIcon size={16} />
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </PopoverContent>
          </Popover>

          <Popover
            open={mentionOpen}
            onOpenChange={(next) => {
              if (!next && handoffGuardRef.current) return;
              setMentionOpen(next);
              if (next) {
                setPlusOpen(false);
                setSlashOpen(false);
                setMentionHighlight(0);
              }
            }}
          >
            <PopoverAnchor className="nex-composer-top-anchor" />
            <PopoverContent
              align="start"
              side="top"
              sideOffset={6}
              instant
              className="nex-composer-trigger-menu"
              onOpenAutoFocus={(event) => event.preventDefault()}
              onFocusOutside={(event) => {
                const fieldEl = editorRef.current?.getElement() ?? null;
                if (
                  handoffGuardRef.current ||
                  event.target === fieldEl ||
                  fieldEl?.contains(event.target as Node)
                ) {
                  event.preventDefault();
                }
              }}
              onInteractOutside={(event) => {
                const fieldEl = editorRef.current?.getElement() ?? null;
                if (
                  handoffGuardRef.current ||
                  event.target === fieldEl ||
                  fieldEl?.contains(event.target as Node)
                ) {
                  event.preventDefault();
                }
              }}
            >
              {mentionItems.length === 0 ? (
                <p className="nex-composer-trigger-empty">
                  {t("conv.mentionEmpty")}
                </p>
              ) : (
                <ul
                  role="listbox"
                  aria-label={t("conv.mentionMenuAria")}
                  className="nex-composer-trigger-list"
                >
                  {mentionItems.map((item, idx) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === mentionHighlight}
                        className={
                          "nex-composer-trigger-option" +
                          (idx === mentionHighlight ? " is-highlighted" : "")
                        }
                        onClick={() => runMentionItem(item)}
                      >
                        <span className="nex-composer-trigger-icon" aria-hidden="true">
                          {mentionItemIcon(item.id, item.kind)}
                        </span>
                        <span className="nex-composer-trigger-cmd">
                          {item.label}
                        </span>
                        <span
                          className="nex-composer-trigger-desc"
                          title={item.detail}
                        >
                          {item.detail}
                        </span>
                        {item.kind === "action" && (
                          <span className="nex-composer-trigger-chevron" aria-hidden="true">
                            <ChevronRightIcon size={16} />
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </PopoverContent>
          </Popover>

          {attachments.length > 0 && (
            <ul
              className="nex-composer-attachments"
              aria-label={t("conv.attachedFiles")}
            >
              {attachments.map((attachment) => (
                <li key={attachment.id} className="nex-chip">
                  <PaperclipIcon className="nex-chip-icon" />
                  <span className="nex-attachment-text">
                    <span
                      className="nex-chip-name"
                      title={attachment.file_name}
                    >
                      {attachment.file_name}
                    </span>
                    {attachment.availability === "missing" && <span className="nex-attachment-missing">{t("conv.attachmentMissing")}</span>}
                    {formatBytes(attachment.file_size_bytes) !== null && (
                      <span className="nex-chip-size">
                        {formatBytes(attachment.file_size_bytes)}
                      </span>
                    )}
                  </span>
                  <IconButton
                    label={t("conv.removeFile", { name: attachment.file_name })}
                    size="sm"
                    className="nex-chip-remove"
                    disabled={attachmentsBusy || sending}
                    onClick={() => void onRemoveAttachment(attachment.id)}
                  >
                    <CloseIcon />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}

          {effectivePlan && (
            <div className="nex-composer-prompt-row">
              <span
                className="nex-composer-plan-chip"
                role="status"
                data-state="on"
              >
                <Tooltip
                  label={t("conv.planActiveHint")}
                  side="top"
                  align="start"
                >
                  <span className="nex-composer-plan-chip-content">
                    <TaskIcon
                      size={16}
                      className="nex-composer-plan-chip-icon"
                    />
                    <span className="nex-composer-plan-chip-label">
                      {t("conv.planToggleAria")}
                    </span>
                  </span>
                </Tooltip>
                <IconButton
                  size="sm"
                  tooltipSide="top"
                  className="nex-chip-remove"
                  disabled={busy}
                  label={t("conv.planDisableAria")}
                  onClick={() => setPlanEnabled(false)}
                >
                  <CloseIcon size={16} />
                </IconButton>
              </span>
            </div>
          )}

          <div className="nex-composer-field">
            <ComposerEditor
              ref={editorRef}
              draft={draft}
              placeholder={
                live ? t("composer.livePlaceholder") : t("conv.messagePlaceholder")
              }
              ariaLabel={t("conv.messageAria")}
              ariaControls={slashOpen && slashItems.length > 0 ? slashListId : undefined}
              ariaActiveDescendant={
                slashOpen && slashItems.length > 0
                  ? `${slashListId}-${activeSlashIndex}`
                  : undefined
              }
              disabled={busy}
              isActive={isActive}
              conversationId={conversationId}
              canAttach={canAttach}
              catalog={tokenCatalog}
              onDraftInput={handleDraftInput}
              onSelectionChange={handleSelectionChange}
              onTokensChange={handleTokensChange}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                const liveLength = editorRef.current?.getTextLength() ?? 0;
                setCaret(
                  clampCaretPosition(
                    editorRef.current?.getCaretOffset() ?? liveLength,
                    liveLength
                  )
                );
              }}
              onFocus={() => {
                if (!composingRef.current && draft.length === 0) {
                  setCaret(0);
                }
              }}
              onClick={() => {
                if (!composingRef.current && draft.length === 0) {
                  setCaret(0);
                }
              }}
              onDropPaths={onDropPaths}
              onPasteFiles={onPasteFiles}
              onKeyDown={(event) => {
                if (slashOpen) {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setSlashOpen(false);
                    return;
                  }
                  if (event.key === "ArrowDown" && slashItems.length > 0) {
                    event.preventDefault();
                    setSlashHighlight((i) =>
                      stepSlashIndex(i ?? defaultSlashIndex, 1)
                    );
                    return;
                  }
                  if (event.key === "ArrowUp" && slashItems.length > 0) {
                    event.preventDefault();
                    setSlashHighlight((i) =>
                      stepSlashIndex(i ?? defaultSlashIndex, -1)
                    );
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    if (slashHighlight === null && runExactSlash()) {
                      event.preventDefault();
                      return;
                    }
                    const target = slashItems[activeSlashIndex];
                    if (target && !target.disabled) {
                      event.preventDefault();
                      runSlashItem(target);
                      return;
                    }
                  }
                }
                if (mentionOpen) {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setMentionOpen(false);
                    return;
                  }
                  if (event.key === "ArrowDown" && mentionItems.length > 0) {
                    event.preventDefault();
                    setMentionHighlight((i) => (i + 1) % mentionItems.length);
                    return;
                  }
                  if (event.key === "ArrowUp" && mentionItems.length > 0) {
                    event.preventDefault();
                    setMentionHighlight(
                      (i) => (i - 1 + mentionItems.length) % mentionItems.length
                    );
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    const target = mentionItems[mentionHighlight];
                    if (target) {
                      event.preventDefault();
                      runMentionItem(target);
                      return;
                    }
                  }
                }
                if (
                  event.key === "Tab" &&
                  event.shiftKey &&
                  !event.ctrlKey &&
                  !event.altKey &&
                  !event.metaKey &&
                  agentMode &&
                  !busy
                ) {
                  event.preventDefault();
                  togglePlanMode();
                  return;
                }
                // shortcut:composer.send (Shift+Enter = shortcut:composer.newline).
                // Stage 13 (#19): during a live run, non-empty Enter steers via
                // onClarifyNow (matching the ■ <-> ↑ button morph), while
                // Alt+Enter enqueues when onQueuePrompt is available.
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (live) {
                    if (
                      event.altKey &&
                      onQueuePrompt &&
                      ready &&
                      !liveActionBusy &&
                      !liveTextOnlyBlocked &&
                      hasLiveDraft
                    ) {
                      onQueuePrompt();
                    } else if (canLiveSteer && !liveActionBusy) {
                      onClarifyNow?.();
                    }
                  } else {
                    submitDraft();
                  }
                }
              }}
            />
          </div>

          <div className="nex-composer-bar">
            {/* "+" consolidated action menu (available in both Chat and Agent
                modes). Typing `/` or `@` in the field also opens the anchored
                100%-width menus above. */}
            <div className="nex-composer-plus-anchor">
              <Popover
                open={plusOpen}
                onOpenChange={(next) => {
                  if (next) {
                    plusLayout.measure();
                    setPlusActiveIndex(
                      firstEnabledPlusIndex >= 0 ? firstEnabledPlusIndex : null
                    );
                  }
                  setPlusOpen(next);
                  if (next) {
                    setSlashOpen(false);
                    setMentionOpen(false);
                  }
                }}
              >
                <PopoverAnchor asChild>
                  <span
                    ref={plusLayout.anchorRef}
                    className="nex-composer-anchor-wrap"
                  >
                    <PopoverTrigger asChild>
                      <Button
                        ref={plusTriggerRef}
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="nex-composer-attach rounded-full border-border"
                        aria-label={t("conv.plusMenuAria")}
                        disabled={busy}
                      >
                        <PlusIcon />
                      </Button>
                    </PopoverTrigger>
                  </span>
                </PopoverAnchor>
                <PopoverContent
                  align="start"
                  side={plusLayout.side}
                  sideOffset={plusLayout.sideOffset}
                  collisionPadding={8}
                  style={
                    plusLayout.maxHeight === undefined
                      ? undefined
                      : { maxHeight: plusLayout.maxHeight }
                  }
                  className="nex-composer-plus-menu"
                  onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    plusListRef.current?.focus();
                  }}
                  onCloseAutoFocus={(event) => {
                    if (handoffTargetRef.current !== null) {
                      event.preventDefault();
                      handoffTargetRef.current = null;
                      editorRef.current?.focus();
                    }
                  }}
                >
                  <div
                    ref={plusListRef}
                    role="menu"
                    tabIndex={-1}
                    aria-label={t("conv.plusMenuTitle")}
                    aria-activedescendant={activePlusItemId}
                    className="nex-composer-plus-list"
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setPlusActiveIndex((cur) =>
                          stepPlusIndex(cur ?? resolvedPlusIndex, 1)
                        );
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setPlusActiveIndex((cur) =>
                          stepPlusIndex(cur ?? resolvedPlusIndex, -1)
                        );
                        return;
                      }
                      if (event.key === "Home") {
                        event.preventDefault();
                        const first = plusItems.findIndex((i) => !i.disabled);
                        setPlusActiveIndex(first >= 0 ? first : null);
                        return;
                      }
                      if (event.key === "End") {
                        event.preventDefault();
                        let last = -1;
                        for (let i = plusItems.length - 1; i >= 0; i -= 1) {
                          if (!plusItems[i]!.disabled) {
                            last = i;
                            break;
                          }
                        }
                        setPlusActiveIndex(last >= 0 ? last : null);
                        return;
                      }
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        if (resolvedPlusIndex !== null) {
                          const target = plusItems[resolvedPlusIndex];
                          if (target && !target.disabled) target.run();
                        }
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setPlusOpen(false);
                        plusTriggerRef.current?.focus();
                      }
                    }}
                  >
                    {plusItems.map((item, idx) => (
                      <Fragment key={item.id}>
                        {item.separatorBefore && (
                          <div
                            role="separator"
                            className="nex-composer-plus-sep"
                          />
                        )}
                        <button
                          id={`${plusListId}-${item.id}`}
                          type="button"
                          role={item.role}
                          tabIndex={-1}
                          aria-checked={
                            item.role === "menuitemcheckbox"
                              ? item.checked
                              : undefined
                          }
                          className={
                            "nex-composer-trigger-option" +
                            (idx === resolvedPlusIndex ? " is-highlighted" : "")
                          }
                          disabled={item.disabled}
                          onMouseEnter={() => {
                            if (!item.disabled) setPlusActiveIndex(idx);
                          }}
                          onClick={item.run}
                        >
                          <span
                            className="nex-composer-trigger-icon"
                            aria-hidden="true"
                          >
                            {item.id === "attach" ? (
                              <PaperclipIcon size={16} />
                            ) : item.id === "slash" ? (
                              <code className="nex-composer-plus-glyph">/</code>
                            ) : item.id === "mention" ? (
                              <code className="nex-composer-plus-glyph">@</code>
                            ) : (
                              <TaskIcon size={16} />
                            )}
                          </span>
                          <span className="nex-composer-plus-label">
                            {item.label}
                          </span>
                          {item.hint && (
                            <span className="nex-composer-plus-hint">
                              {item.hint}
                            </span>
                          )}
                          {item.role === "menuitemcheckbox" && item.checked && (
                            <span
                              className="nex-composer-plus-check"
                              aria-hidden="true"
                            >
                              <CheckIcon size={16} />
                            </span>
                          )}
                        </button>
                      </Fragment>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            <span className="nex-composer-bar-spacer" />

            {/* The trailing group is ONE flex item, not four: in a split
                pane the row wraps, and loose items split across the break
                (the model name on line one, Send alone on line two).
                Wrapped together, the group moves as a unit and keeps its
                internal rhythm. */}
            <span className="nex-composer-bar-trailing">
              {agentMode && (
                <Popover
                  open={accessOpen}
                  onOpenChange={(next) => {
                    setAccessOpen(next);
                    if (next) accessLayout.measure();
                    else accessPointerOpenRef.current = false;
                  }}
                >
                  <PopoverAnchor asChild>
                    <span
                      ref={accessLayout.anchorRef}
                      className="nex-composer-anchor-wrap"
                    >
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="nex-composer-autonomy-trigger"
                          aria-label={t("access.label")}
                          onPointerDown={() => {
                            accessPointerOpenRef.current = true;
                          }}
                          onKeyDown={() => {
                            accessPointerOpenRef.current = false;
                          }}
                        >
                          <AccessProfileIcon
                            profile={autonomy.access.profile}
                            className="nex-composer-autonomy-icon"
                          />
                          <span className="nex-composer-autonomy-name">
                            {t(`access.${autonomy.access.profile}`)}
                          </span>
                          <ChevronDownIcon />
                        </Button>
                      </PopoverTrigger>
                    </span>
                  </PopoverAnchor>
                  <PopoverContent
                    align="start"
                    side={accessLayout.side}
                    sideOffset={accessLayout.sideOffset}
                    collisionPadding={12}
                    style={
                      accessLayout.maxHeight === undefined
                        ? undefined
                        : { maxHeight: accessLayout.maxHeight }
                    }
                    className="nex-composer-autonomy-menu"
                    onOpenAutoFocus={(event) => {
                      if (accessPointerOpenRef.current) {
                        accessPointerOpenRef.current = false;
                        event.preventDefault();
                        (event.currentTarget as HTMLElement).focus({
                          preventScroll: true,
                        });
                      }
                    }}
                  >
                    <AccessProfileControl
                      store={autonomy.access}
                      onProfileChange={onAccessProfileChange}
                      showLabel={false}
                      variant="list"
                    />
                  </PopoverContent>
                </Popover>
              )}

              {/* The context ring sits left of the model trigger — the
                reference order is ring → model → Send. It is the composer's
                only reading of the context window, and it reads `n/a` rather
                than inventing 0%. Inside the trailing group, so the bar still
                wraps ring+model+Send as one unit in a split pane. */}
              {conversationId !== null && (
                <ContextRing
                  conversationId={conversationId}
                  revision={contextRevision}
                  selectedConnectionId={selectedConnectionId}
                  selectedModel={selectedModel}
                  onToggleContext={onToggleContext}
                  contextOpen={contextOpen}
                />
              )}

              {/* Model picker (R6-02 / Stage 13 #31): clean provider-grouped
                model list only, anchored to a non-scaling PopoverAnchor. */}
              <ModelPicker
                selectedModel={selectedModel}
                models={models}
                onSelectModel={onSelectModel}
                connectionGroups={connectionGroups}
                selectedConnectionId={selectedConnectionId}
                onSelectConnectionModel={onSelectConnectionModel}
                capabilities={selectedCapabilities}
                capabilitiesByKey={capabilitiesByKey}
                selectedEffort={selectedEffort}
                onSelectEffort={onSelectEffort}
                modelError={modelError}
                onOpenSettings={onOpenSettings}
              />

              {live && agentMode && onQueuePrompt && hasLiveDraft && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="nex-composer-queue-btn"
                  disabled={!ready || liveActionBusy || liveTextOnlyBlocked}
                  onClick={onQueuePrompt}
                >
                  {t("composer.queuePrompt")}
                </Button>
              )}

              {canLiveSteer && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="shrink-0 rounded-full"
                  aria-label={t("conv.stopAria")}
                  onClick={onStop}
                >
                  <StopIcon size={16} className="size-3" />
                </Button>
              )}

              {/* Primary action button (Stage 13 #19):
                  idle   muted plate + arrow (no draft, no run)
                  armed  light plate + arrow
                  stop   light plate + filled square (live run, empty draft)
                  steer  light plate + arrow (clarify, with Stop still available beside it) */}
              <Button
                ref={primaryButtonRef}
                size="icon"
                variant="default"
                className={
                  "nex-composer-send rounded-full disabled:border-transparent " +
                  (live || canSend
                    ? "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed"
                    : "bg-secondary text-muted-foreground disabled:bg-secondary disabled:text-muted-foreground disabled:opacity-100")
                }
                disabled={primaryDisabled}
                aria-busy={
                  (!live && busy) || (canLiveSteer && liveActionBusy) || undefined
                }
                aria-label={
                  showStop
                    ? t("conv.stopAria")
                    : canLiveSteer
                      ? t("composer.clarifySendAria")
                      : t("conv.sendAria")
                }
                data-state={
                  showStop
                    ? "stop"
                    : canLiveSteer
                      ? "steer"
                      : canSend
                        ? "armed"
                        : "idle"
                }
                onKeyDown={(event) => {
                  if (event.key !== " " && event.key !== "Enter") return;
                  if (event.repeat) {
                    event.preventDefault();
                  } else if (event.key === " ") {
                    spacePressed.current = true;
                  }
                }}
                onKeyUp={(event) => {
                  if (event.key !== " ") return;
                  // Space activates on keyup. Cancel the native click here
                  // if this seat changed underneath the gesture. Do not
                  // reject detail=0 clicks: assistive activation uses them.
                  if (!spacePressed.current) event.preventDefault();
                  spacePressed.current = false;
                }}
                onBlur={() => {
                  spacePressed.current = false;
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  pointerPresses.current.set(
                    event.pointerId,
                    primaryGeneration.current
                  );
                }}
                onClick={(event) => {
                  const native = event.nativeEvent;
                  const pointerId =
                    "pointerId" in native && typeof native.pointerId === "number"
                      ? native.pointerId
                      : event.detail > 0
                        ? releasedPointer.current
                        : null;
                  if (pointerId !== null && pointerId >= 0) {
                    const pressedGeneration = pointerPresses.current.get(pointerId);
                    pointerPresses.current.delete(pointerId);
                    if (releasedPointer.current === pointerId) {
                      releasedPointer.current = null;
                    }
                    // A fresh keyboard/AT click never consumes a held
                    // pointer. Its later release must not act on a new run.
                    if (
                      pressedGeneration !== undefined &&
                      pressedGeneration !== primaryGeneration.current
                    ) return;
                  }
                  if (showStop) onStop();
                  else if (canLiveSteer) onClarifyNow?.();
                  else submitDraft();
                }}
              >
                <span className="nex-composer-send-morph" aria-hidden="true">
                  <span
                    className={
                      "nex-composer-send-icon" + (showStop ? " is-visible" : "")
                    }
                    data-icon="stop"
                    data-visible={showStop ? "true" : "false"}
                  >
                    <StopIcon size={16} className="size-3" />
                  </span>
                  <span
                    className={
                      "nex-composer-send-icon" + (!showStop ? " is-visible" : "")
                    }
                    data-icon="send"
                    data-visible={!showStop ? "true" : "false"}
                  >
                    <ArrowUpIcon
                      size={20}
                      className="size-5"
                    />
                  </span>
                </span>
              </Button>
            </span>
          </div>
        </div>

        {/* A hint row is only worth its line when it is ACTIONABLE. "Enter
            to send" restated what the field already does and sat under the
            composer on every screen; the setup hint is the one case where
            the composer cannot work and says what to do about it. */}
        {selectedConnectionId === CHATGPT_PLAN_PROVIDER && (
          <div className="nex-composer-plan-bar" role="note">
            <ChatGptMarkIcon size={16} className="nex-composer-plan-icon" />
            <span className="nex-composer-plan-text">
              {t("conv.chatgptPlanUsage")}
            </span>
            <a
              href={CHATGPT_MANAGE_USAGE_URL}
              rel="noreferrer noopener"
              className="nex-composer-plan-link"
              onClick={(event) => {
                event.preventDefault();
                void openExternalUrl(CHATGPT_MANAGE_USAGE_URL).catch(() => {});
              }}
            >
              {t("conv.chatgptPlanManageUsage")}
            </a>
          </div>
        )}
        {live && attachments.length > 0 && <p className="nex-composer-hint" role="status">{t("conv.attachmentsWaitForRun")}</p>}
        {!ready && (
          <p className="nex-composer-hint">
            <span className="nex-composer-shortcut">
              {t("conv.hintSetup")}{" "}
            </span>
            <NexoraButton variant="quiet" size="sm" onClick={onOpenSettings}>
              {t("conv.openSettings")}
            </NexoraButton>
          </p>
        )}
      </div>
    </div>
  );
}
