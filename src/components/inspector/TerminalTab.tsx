//! Terminal tab inside RightOverviewPanel (Stage 13 UI-PR 5, `#32`).
//! Hosts the full-height interactive ConPTY xterm.js terminal (`TerminalDrawer`
//! in `embedded` mode) and keeps the shell session alive across tab switches.

import { useEffect } from "react";

import { markSetupTerminalOpened } from "../../lib/useSetupChecklist";
import TerminalDrawer from "../TerminalDrawer";

export interface TerminalTabProps {
  /** Whether the terminal PTY has been activated while the panel is open. */
  mounted: boolean;
  /** Whether the Terminal tab is the currently visible inspector tab. */
  active: boolean;
  onClose: () => void;
  selectedProvider?: string | null;
  selectedModel?: string | null;
}

export default function TerminalTab({
  mounted,
  active,
  onClose,
  selectedProvider,
  selectedModel,
}: TerminalTabProps) {
  useEffect(() => {
    if (mounted) {
      markSetupTerminalOpened();
    }
  }, [mounted]);

  return (
    <TerminalDrawer
      open={mounted}
      active={active}
      embedded
      onClose={onClose}
      selectedProvider={selectedProvider}
      selectedModel={selectedModel}
    />
  );
}
