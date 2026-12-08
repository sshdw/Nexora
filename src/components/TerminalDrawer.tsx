import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  formatIpcError,
  onTerminalPtyExit,
  onTerminalPtyOutput,
  terminalPtyKill,
  terminalPtyResize,
  terminalPtySpawn,
  terminalPtyWrite,
  type PtySessionInfo,
  type TerminalPtyExitEvent,
  type TerminalPtyOutputEvent,
} from "../lib/tauri";
import { useStrings } from "../lib/useLocale";
import { useReducedMotion } from "../lib/useReducedMotion";
import Button from "./Button";
import IconButton from "./IconButton";
import { CloseIcon, TerminalIcon } from "./icons";

export interface TerminalDrawerProps {
  open: boolean;
  onClose: () => void;
  /** When true, renders full-height inside RightOverviewPanel without a close button. */
  embedded?: boolean;
  /** When embedded inside a tab bar, indicates whether this tab is currently visible. */
  active?: boolean;
  selectedProvider?: string | null;
  selectedModel?: string | null;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MIN_SYNC_COLS = 10;
const MIN_SYNC_ROWS = 4;
const TERMINAL_FONT_FAMILY =
  '"Cascadia Mono", "Cascadia Code", "JetBrains Mono", "Segoe UI Mono", Consolas, monospace';
const TERMINAL_FONT_SIZE = 13;
const TERMINAL_LINE_HEIGHT = 1.2;

let colorProbeCtx: CanvasRenderingContext2D | null | undefined;

function readCssVar(
  style: CSSStyleDeclaration,
  name: string
): string | undefined {
  const value = style.getPropertyValue(name).trim();
  return value.length > 0 ? value : undefined;
}

/** Resolve OKLCH/CSS color tokens to exact sRGB hex/rgba so xterm.js canvas
 *  matches `--bg-canvas` pixel-for-pixel across Dark, Light, and High-Contrast. */
function resolveCssColorForXterm(
  raw: string | undefined
): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("#") || raw.startsWith("rgb")) return raw;
  if (typeof document === "undefined") return raw;
  try {
    if (colorProbeCtx === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorProbeCtx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!colorProbeCtx) return raw;
    colorProbeCtx.clearRect(0, 0, 1, 1);
    colorProbeCtx.fillStyle = raw;
    colorProbeCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = colorProbeCtx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return raw;
    if (a === 255) {
      return `#${[r, g, b]
        .map((c) => c.toString(16).padStart(2, "0"))
        .join("")}`;
    }
    return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch {
    return raw;
  }
}

function readTerminalTheme(): ITheme {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return {};
  }
  const root = document.documentElement;
  const isLight = root.getAttribute("data-theme") === "light";
  const style = window.getComputedStyle(root);
  const bg = resolveCssColorForXterm(
    readCssVar(style, "--bg-canvas") ??
      readCssVar(style, "--color-surface-container-lowest")
  );
  const fg = resolveCssColorForXterm(
    readCssVar(style, "--foreground") ?? readCssVar(style, "--color-on-surface")
  );
  const muted = resolveCssColorForXterm(
    readCssVar(style, "--muted-foreground") ??
      readCssVar(style, "--color-on-surface-variant")
  );
  const tertiary = resolveCssColorForXterm(
    readCssVar(style, "--text-3") ??
      readCssVar(style, "--color-on-surface-tertiary")
  );
  const selection = resolveCssColorForXterm(readCssVar(style, "--state-selected"));
  const scrollThumb = resolveCssColorForXterm(
    readCssVar(style, "--scrollbar-thumb")
  );
  const scrollThumbHover = resolveCssColorForXterm(
    readCssVar(style, "--scrollbar-thumb-hover")
  );
  const err = resolveCssColorForXterm(
    readCssVar(style, "--state-err") ?? readCssVar(style, "--color-error")
  );
  const ok = resolveCssColorForXterm(
    readCssVar(style, "--state-ok") ?? readCssVar(style, "--color-success")
  );

  const fallbackBg = isLight ? "#F9FAFB" : "#0E0E11";
  const fallbackFg = isLight ? "#111213" : "#EDEAE7";

  const theme: ITheme = {
    background: bg ?? fallbackBg,
    foreground: fg ?? fallbackFg,
    cursor: fg ?? fallbackFg,
    cursorAccent: bg ?? fallbackBg,
    black: bg ?? fallbackBg,
    white: fg ?? fallbackFg,
    brightWhite: fg ?? fallbackFg,
  };
  if (tertiary) theme.brightBlack = tertiary;
  if (err) {
    theme.red = err;
    theme.brightRed = err;
  }
  if (ok) {
    theme.green = ok;
    theme.brightGreen = ok;
  }
  if (muted) {
    theme.yellow = muted;
    theme.brightYellow = muted;
    theme.blue = muted;
    theme.brightBlue = muted;
    theme.cyan = muted;
    theme.brightCyan = muted;
  }
  if (tertiary) {
    theme.magenta = tertiary;
    theme.brightMagenta = tertiary;
  }
  if (selection) theme.selectionBackground = selection;
  if (scrollThumb) theme.scrollbarSliderBackground = scrollThumb;
  if (scrollThumbHover) {
    theme.scrollbarSliderHoverBackground = scrollThumbHover;
    theme.scrollbarSliderActiveBackground = scrollThumbHover;
  }
  return theme;
}

export default function TerminalDrawer({
  open,
  onClose,
  embedded = false,
  active = true,
}: TerminalDrawerProps) {
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const [sessionInfo, setSessionInfo] = useState<PtySessionInfo | null>(null);
  const [starting, setStarting] = useState(false);
  const [exitedCode, setExitedCode] = useState<number | null | undefined>(
    undefined
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
  });
  const spawnSeqRef = useRef(0);
  const disposedRef = useRef(true);
  const pendingOutputRef = useRef<TerminalPtyOutputEvent[]>([]);
  const pendingExitRef = useRef<TerminalPtyExitEvent[]>([]);
  const errorSpawnRef = useRef(t("term.errorSpawn"));
  errorSpawnRef.current = t("term.errorSpawn");

  const fitTerminal = useCallback((): { cols: number; rows: number } => {
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (fitAddon) {
      try {
        fitAddon.fit();
      } catch {
        // Non-visual layout (e.g. jsdom or zero-width transition frame).
      }
    }
    const cols =
      term && Number.isFinite(term.cols) && term.cols > 0
        ? term.cols
        : DEFAULT_COLS;
    const rows =
      term && Number.isFinite(term.rows) && term.rows > 0
        ? term.rows
        : DEFAULT_ROWS;
    return { cols, rows };
  }, []);

  const syncPtySize = useCallback(
    (force = false) => {
      const { cols, rows } = fitTerminal();
      if (cols < MIN_SYNC_COLS || rows < MIN_SYNC_ROWS) {
        return;
      }
      const prev = lastSizeRef.current;
      const changed = prev.cols !== cols || prev.rows !== rows;
      lastSizeRef.current = { cols, rows };
      const sid = sessionIdRef.current;
      if (sid && (force || changed)) {
        void terminalPtyResize(sid, cols, rows).catch(() => {});
      }
    },
    [fitTerminal]
  );

  const startSession = useCallback(async () => {
    const mySeq = ++spawnSeqRef.current;
    const prevSid = sessionIdRef.current;
    sessionIdRef.current = null;
    pendingOutputRef.current = [];
    pendingExitRef.current = [];
    setErrorMsg(null);
    setExitedCode(undefined);
    setStarting(true);

    if (prevSid) {
      await terminalPtyKill(prevSid).catch(() => {});
    }
    if (disposedRef.current || spawnSeqRef.current !== mySeq) return;

    const { cols, rows } = fitTerminal();
    lastSizeRef.current = { cols, rows };

    try {
      const info = await terminalPtySpawn(cols, rows);
      if (disposedRef.current || spawnSeqRef.current !== mySeq) {
        void terminalPtyKill(info.session_id).catch(() => {});
        return;
      }

      sessionIdRef.current = info.session_id;
      setSessionInfo(info);
      setStarting(false);

      const term = termRef.current;
      const queuedOutput = pendingOutputRef.current;
      pendingOutputRef.current = [];
      for (const ev of queuedOutput) {
        if (ev.session_id === info.session_id) {
          term?.write(ev.data);
        }
      }

      const queuedExits = pendingExitRef.current;
      pendingExitRef.current = [];
      const matchingExit = queuedExits.find(
        (ev) => ev.session_id === info.session_id
      );
      if (matchingExit) {
        sessionIdRef.current = null;
        setExitedCode(matchingExit.exit_code);
      } else {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (!disposedRef.current) {
              syncPtySize(true);
              termRef.current?.focus();
            }
          });
        } else {
          syncPtySize(true);
        }
      }

      term?.focus();
    } catch (cause) {
      if (disposedRef.current || spawnSeqRef.current !== mySeq) return;
      setStarting(false);
      setSessionInfo(null);
      setErrorMsg(formatIpcError(cause, errorSpawnRef.current));
    }
  }, [fitTerminal, syncPtySize]);

  useEffect(() => {
    if (!open) return;
    const container = xtermHostRef.current;
    if (!container) return;

    disposedRef.current = false;

    const term = new Terminal({
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: TERMINAL_FONT_SIZE,
      lineHeight: TERMINAL_LINE_HEIGHT,
      cursorStyle: "block",
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      cursorBlink: !reducedMotionRef.current,
      customGlyphs: true,
      convertEol: false,
      scrollback: 5000,
      theme: readTerminalTheme(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    termRef.current = term;
    fitAddonRef.current = fitAddon;

    // Re-measure character cells once bundled monospace webfonts settle (#32)
    // so Unicode box-drawing glyphs in full-screen TUIs align cleanly.
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (disposedRef.current || termRef.current !== term) return;
        term.clearTextureAtlas?.();
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (!disposedRef.current) {
              syncPtySize(true);
            }
          });
        } else {
          syncPtySize(true);
        }
      });
    }

    const dataDisposable = term.onData((data) => {
      const sid = sessionIdRef.current;
      if (sid) {
        void terminalPtyWrite(sid, data).catch(() => {});
      }
    });

    let resizeRafId: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (disposedRef.current) return;
        if (typeof requestAnimationFrame !== "function") {
          syncPtySize(false);
          return;
        }
        if (resizeRafId !== null) {
          cancelAnimationFrame(resizeRafId);
        }
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = null;
          if (!disposedRef.current) {
            syncPtySize(false);
          }
        });
      });
      resizeObserver.observe(container);
    }

    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      themeObserver = new MutationObserver(() => {
        if (!disposedRef.current && termRef.current) {
          termRef.current.options.theme = readTerminalTheme();
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    let unlistenOutput: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;

    void Promise.all([
      onTerminalPtyOutput((ev) => {
        if (disposedRef.current) return;
        const activeSid = sessionIdRef.current;
        if (activeSid === null) {
          pendingOutputRef.current.push(ev);
          return;
        }
        if (ev.session_id === activeSid) {
          term.write(ev.data);
        }
      }),
      onTerminalPtyExit((ev) => {
        if (disposedRef.current) return;
        const activeSid = sessionIdRef.current;
        if (activeSid === null) {
          pendingExitRef.current.push(ev);
          return;
        }
        if (ev.session_id === activeSid) {
          sessionIdRef.current = null;
          setExitedCode(ev.exit_code);
        }
      }),
    ]).then(([offOut, offExit]) => {
      if (disposedRef.current) {
        offOut();
        offExit();
        return;
      }
      unlistenOutput = offOut;
      unlistenExit = offExit;
      void startSession();
    });

    return () => {
      disposedRef.current = true;
      spawnSeqRef.current += 1;
      const activeSid = sessionIdRef.current;
      sessionIdRef.current = null;
      pendingOutputRef.current = [];
      pendingExitRef.current = [];
      if (activeSid) {
        void terminalPtyKill(activeSid).catch(() => {});
      }
      if (unlistenOutput) unlistenOutput();
      if (unlistenExit) unlistenExit();
      if (resizeRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(resizeRafId);
      }
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      setSessionInfo(null);
      setStarting(false);
      setExitedCode(undefined);
      setErrorMsg(null);
    };
  }, [open, startSession, syncPtySize]);

  // Live reactive reduced-motion sync for cursor blinking (#32).
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.cursorBlink = !reducedMotion;
    }
  }, [reducedMotion]);

  // When embedded inside RightOverviewPanel, re-fit & focus on returning to tab.
  useEffect(() => {
    if (!open || !active || !termRef.current) return;
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => {
        if (!disposedRef.current) {
          syncPtySize(true);
          termRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(id);
    }
    syncPtySize(true);
    termRef.current.focus();
    return undefined;
  }, [open, active, syncPtySize]);

  const handleClear = useCallback(() => {
    termRef.current?.clear();
    termRef.current?.focus();
  }, []);

  const handleRestart = useCallback(() => {
    termRef.current?.reset();
    void startSession();
  }, [startSession]);

  if (!open) return null;

  const metaLabel = sessionInfo
    ? `${sessionInfo.shell_name} · ${sessionInfo.cwd}`
    : starting
      ? t("term.starting")
      : null;

  const exitedLabel =
    exitedCode !== undefined
      ? exitedCode === null
        ? t("term.exited")
        : t("term.exitedCode").replace("{code}", String(exitedCode))
      : null;

  return (
    <section
      className={"nex-terminal-drawer" + (embedded ? " is-embedded" : "")}
      aria-label={t("term.title")}
    >
      <header className="nex-terminal-drawer-header">
        <div className="nex-terminal-drawer-title">
          {!embedded && (
            <>
              <TerminalIcon size={16} />
              <span>{t("term.title")}</span>
            </>
          )}
          {metaLabel && (
            <span className="nex-terminal-drawer-meta">{metaLabel}</span>
          )}
          {exitedLabel && (
            <span className="nex-terminal-drawer-status is-exited" role="status">
              {exitedLabel}
            </span>
          )}
        </div>
        <div className="nex-terminal-drawer-actions">
          <Button
            type="button"
            variant="quiet"
            size="sm"
            onClick={handleClear}
          >
            {t("term.clear")}
          </Button>
          <Button
            type="button"
            variant="quiet"
            size="sm"
            disabled={starting}
            onClick={handleRestart}
          >
            {t("term.restart")}
          </Button>
          {!embedded && (
            <IconButton size="sm" label={t("term.close")} onClick={onClose}>
              <CloseIcon size={16} />
            </IconButton>
          )}
        </div>
      </header>

      {errorMsg && (
        <div className="nex-terminal-drawer-error" role="alert">
          {errorMsg}
        </div>
      )}

      <div
        className="nex-terminal-drawer-viewport"
        role="region"
        aria-label={t("term.viewportLabel")}
        onClick={() => termRef.current?.focus()}
      >
        <div ref={xtermHostRef} className="nex-terminal-xterm-host" />
      </div>
    </section>
  );
}
