//! Review / Diff tab inside RightOverviewPanel (Stage 13 UI-PR 5).
//! Reuses VersionControlPanel in compact embedded mode so working-tree diffs,
//! staging, commits, and timeline stay accessible beside the conversation.

import VersionControlPanel from "../VersionControlPanel";

export interface DiffTabProps {
  onClose: () => void;
  onSendToAgent?: (prompt: string) => void;
}

export default function DiffTab({ onClose, onSendToAgent }: DiffTabProps) {
  return (
    <VersionControlPanel
      embedded
      onClose={onClose}
      onSendToAgent={onSendToAgent}
    />
  );
}
