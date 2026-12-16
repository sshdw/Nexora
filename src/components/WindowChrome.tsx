//! Persistent frameless window chrome bar (Stage 15 PR 1, #50).
//!
//! Mounted unconditionally as the first child of `.nex-shell-body` so the drag
//! region and window controls (minimize, maximize/restore, close) remain
//! accessible even when full-screen overlays hide `ConversationTabs`.
//!
//! All `@tauri-apps/api/window` calls are guarded behind `__TAURI_INTERNALS__`
//! so Vitest and browser previews render cleanly without throwing.

import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { useStrings } from "../lib/useLocale";
import { CloseIcon, MinusIcon, SquareIcon } from "./icons";

function hasTauriWindow(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface WindowChromeProps {
  /** Tabstrip slot rendered inside the unified top chrome bar when `!showFullOverlays`. */
  children?: ReactNode;
}

export default function WindowChrome({ children }: WindowChromeProps) {
  const { t } = useStrings();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!hasTauriWindow()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    const appWindow = getCurrentWindow();

    const syncMaximized = () => {
      void appWindow
        .isMaximized()
        .then((next) => {
          if (active) setMaximized(next);
        })
        .catch(() => {});
    };

    syncMaximized();
    void appWindow
      .onResized(() => {
        syncMaximized();
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    if (!hasTauriWindow()) return;
    void getCurrentWindow().minimize().catch(() => {});
  };

  const handleToggleMaximize = () => {
    if (!hasTauriWindow()) return;
    void getCurrentWindow().toggleMaximize().catch(() => {});
  };

  const handleClose = () => {
    if (!hasTauriWindow()) return;
    void getCurrentWindow().close().catch(() => {});
  };

  const hasContent = Boolean(children);

  const handleBarDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target !== event.currentTarget &&
      !(
        target instanceof Element &&
        target.hasAttribute("data-tauri-drag-region")
      )
    ) {
      return;
    }
    handleToggleMaximize();
  };

  return (
    <div
      className="nex-window-chrome"
      data-nex-window-chrome=""
      data-tauri-drag-region
      onDoubleClick={handleBarDoubleClick}
    >
      {children}
      {hasContent && (
        <span className="nex-window-chrome-divider" aria-hidden="true" />
      )}
      <div className="nex-window-chrome-controls">
        <button
          type="button"
          className="nex-window-chrome-btn"
          aria-label={t("window.minimize")}
          onClick={handleMinimize}
        >
          <MinusIcon size={16} />
        </button>
        <button
          type="button"
          className="nex-window-chrome-btn"
          aria-label={t("window.maximize")}
          aria-pressed={maximized}
          onClick={handleToggleMaximize}
        >
          <SquareIcon size={16} />
        </button>
        <button
          type="button"
          className="nex-window-chrome-btn is-close"
          aria-label={t("window.close")}
          onClick={handleClose}
        >
          <CloseIcon size={16} />
        </button>
      </div>
    </div>
  );
}
